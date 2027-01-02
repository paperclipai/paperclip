import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject, type Ref, type RefObject } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, LayoutGroup, motion, useIsPresent, type Transition } from "motion/react";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  defaultDropAnimationSideEffects,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
  type DropAnimation,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { MoreVertical, Pin, PinOff, Plus, Search, Settings, User } from "lucide-react";
import { SIDEBAR_PINNED_AGENTS_MAX, type Agent, type Issue } from "@paperclipai/shared";
import type { Sample } from "@paperclipai/shared/cliplab/model";
import { Link, NavLink } from "@/lib/router";
import { useSidebar } from "@/context/SidebarContext";
import { useCoarsePointer } from "@/hooks/useCoarsePointer";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { useScrollbarWhileScrolling } from "./side-panel/use-scrollbar-while-scrolling";
import { useTouchLongPress } from "@/hooks/useTouchLongPress";
import { motionCssValue, motionEase, motionMilliseconds, motionNumber } from "@/lib/onboarding-motion-tokens";
import {
  DragInertiaTracker,
  applyDragInertiaToSample,
  createNeutralDragInertiaSnapshot,
  type DragInertiaMood,
  type DragInertiaSnapshot,
} from "@/lib/agent-drag-inertia";
import { agentRouteRef, agentUrl, cn } from "@/lib/utils";
import { uiRefresh } from "@/lib/ui-refresh";
import { AgentAvatar } from "./AgentAvatar";
import { SidebarShortcutHint, sidebarShortcutLinkProps, useSidebarShortcutNumber, useSidebarShortcutPick } from "./SidebarNumberShortcuts";
import { AgentCharacter } from "./AgentCharacter";
import { agentChatPinKey } from "./AgentChatPin";
import { CliptoonAddSilhouette } from "./CliptoonAddSilhouette";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Flyout, FlyoutContent, FlyoutTrigger } from "./ui/flyout";

export const PIN_PICKER_PAGE_SIZE = 24;
export const PINNED_AGENT_GRID_PAGE_SIZE = SIDEBAR_PINNED_AGENTS_MAX;
export const PINNED_AGENT_GRID_COLUMNS = 3;

const POST_DRAG_CLICK_GUARD_MS = 100;

export function shouldShowPinnedAgentGridAddTile(
  visibleItemCount: number,
  canPin: boolean,
  availableAgentCount: number,
): boolean {
  return (
    canPin &&
    availableAgentCount > 0 &&
    visibleItemCount > 0 &&
    visibleItemCount % PINNED_AGENT_GRID_COLUMNS !== 0
  );
}

interface GridMotionTiming {
  fastMs: number;
  baseMs: number;
  settleTotalMs: number;
  tileScale: number;
  easeOutExpo: string;
  easeOutExpoTuple: [number, number, number, number] | "linear";
  easeStandardTuple: [number, number, number, number] | "linear";
}

function readGridMotionTiming(): GridMotionTiming {
  const fastMs = motionMilliseconds("--motion-duration-fast");
  const baseMs = motionMilliseconds("--motion-duration-base");
  const slowMs = motionMilliseconds("--motion-duration-slow");
  const instantMs = motionMilliseconds("--motion-duration-instant");
  const tileScale = motionNumber("--sidebar-agent-tile-motion-scale");
  const easeOutExpo = motionCssValue("--motion-ease-out-expo");
  const easeOutExpoTuple = motionEase("--motion-ease-out-expo");
  const easeStandardTuple = motionEase("--motion-ease-standard");
  return {
    fastMs,
    baseMs,
    settleTotalMs: instantMs + slowMs,
    tileScale,
    easeOutExpo,
    easeOutExpoTuple,
    easeStandardTuple,
  };
}

const DROP_ANIMATION_SIDE_EFFECTS = defaultDropAnimationSideEffects({
  styles: {
    active: {
      opacity: "0.35",
    },
  },
});

export interface SidebarPinnedAgentItem {
  key: string;
  agent: Agent;
  to: string;
  unreadCount: number;
  isUnread: boolean;
  isRunning: boolean;
  hasError: boolean;
  isPaused: boolean;
  isPinned: boolean;
}

type AgentGridChatInput = Pick<Issue, "conversationAgentId" | "isUnreadForMe" | "unreadMessageCount"> & {
  updatedAt?: Date | string | null;
};

function chatUpdatedAtMs(chat: AgentGridChatInput | undefined): number {
  if (!chat?.updatedAt) return 0;
  const ms = chat.updatedAt instanceof Date ? chat.updatedAt.getTime() : new Date(chat.updatedAt).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function makeGridItem(
  key: string,
  agent: Agent,
  chat: AgentGridChatInput | undefined,
  flags: { isPinned: boolean },
): SidebarPinnedAgentItem {
  const unreadCount = chat?.unreadMessageCount ?? 0;
  return {
    key,
    agent,
    to: `/chats/${encodeURIComponent(agentRouteRef(agent))}`,
    unreadCount,
    isUnread: Boolean(chat?.isUnreadForMe) || unreadCount > 0,
    isRunning: agent.status === "running",
    hasError: agent.status === "error",
    isPaused: agent.status === "paused",
    isPinned: flags.isPinned,
  };
}

/**
 * Builds the top-of-sidebar agent grid items:
 * 1. Includes all explicitly pinned active agents in pin order.
 * 2. Automatically surfaces any other active agent that has an unread message
 *    or is currently being viewed (`activeAgentId`), ordered most recent first.
 */
export function buildPinnedAgentGridItems(
  pins: readonly string[],
  agents: readonly Agent[],
  chats: readonly AgentGridChatInput[],
  options?: {
    activeAgentId?: string | null;
  },
): SidebarPinnedAgentItem[] {
  if (!agents.length) return [];
  const activeAgentId = options?.activeAgentId ?? null;
  const chatByAgentId = new Map<string, AgentGridChatInput>();
  for (const chat of chats) {
    if (chat.conversationAgentId) chatByAgentId.set(chat.conversationAgentId, chat);
  }
  const activeAgents: Array<{ agent: Agent; pinKey: string; index: number }> = [];
  const agentByPinKey = new Map<string, Agent>();
  for (let index = 0; index < agents.length; index += 1) {
    const agent = agents[index]!;
    if (agent.status === "terminated") continue;
    const pinKey = agentChatPinKey(agent.companyId, agent.id);
    agentByPinKey.set(pinKey, agent);
    activeAgents.push({ agent, pinKey, index });
  }
  if (!activeAgents.length) return [];

  const items: SidebarPinnedAgentItem[] = [];
  const includedAgentIds = new Set<string>();
  let pinnedCount = 0;
  for (const key of pins) {
    if (pinnedCount >= SIDEBAR_PINNED_AGENTS_MAX) break;
    const agent = agentByPinKey.get(key);
    if (!agent || includedAgentIds.has(agent.id)) continue;
    includedAgentIds.add(agent.id);
    pinnedCount += 1;
    items.push(
      makeGridItem(key, agent, chatByAgentId.get(agent.id), {
        isPinned: true,
      }),
    );
  }

  const ephemeralEntries: Array<{
    agent: Agent;
    pinKey: string;
    chat: AgentGridChatInput | undefined;
    updatedAtMs: number;
    index: number;
  }> = [];
  for (const entry of activeAgents) {
    if (includedAgentIds.has(entry.agent.id)) continue;
    const chat = chatByAgentId.get(entry.agent.id);
    const hasUnread = Boolean(chat?.isUnreadForMe) || (chat?.unreadMessageCount ?? 0) > 0;
    const isActive = Boolean(activeAgentId && entry.agent.id === activeAgentId);
    if (!hasUnread && !isActive) continue;
    ephemeralEntries.push({
      agent: entry.agent,
      pinKey: entry.pinKey,
      chat,
      updatedAtMs: chatUpdatedAtMs(chat),
      index: entry.index,
    });
  }
  ephemeralEntries.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.index - b.index);
  for (const entry of ephemeralEntries) {
    includedAgentIds.add(entry.agent.id);
    items.push(
      makeGridItem(entry.pinKey, entry.agent, entry.chat, {
        isPinned: false,
      }),
    );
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

function tileUnreadLabel(item: SidebarPinnedAgentItem): string | undefined {
  if (item.unreadCount > 0) {
    return `${item.unreadCount} unread ${item.unreadCount === 1 ? "message" : "messages"} from ${item.agent.name}`;
  }
  if (item.isUnread) {
    return `Unread messages from ${item.agent.name}`;
  }
  return undefined;
}

function AgentTileStatusDot({ item }: { item: SidebarPinnedAgentItem }) {
  const statusDot = item.hasError ? (
    <span
      data-slot="pinned-agent-status"
      aria-label={`${item.agent.name} needs attention`}
      className={cn(
        "pointer-events-none absolute bottom-0 inline-flex size-2 rounded-full bg-destructive ring-2 ring-sidebar",
        item.isUnread ? "-left-0.5" : "-right-0.5",
      )}
    />
  ) : item.isPaused ? (
    <span
      data-slot="pinned-agent-status"
      aria-label={`${item.agent.name} is paused`}
      className={cn(
        "pointer-events-none absolute bottom-0 inline-flex size-2 rounded-full bg-warning ring-2 ring-sidebar",
        item.isUnread ? "-left-0.5" : "-right-0.5",
      )}
    />
  ) : null;

  const unreadDot = item.isUnread ? (
    <span
      data-slot="pinned-agent-unread"
      aria-label={tileUnreadLabel(item)}
      className="pointer-events-none absolute -right-0.5 bottom-0 inline-flex size-2 rounded-full bg-interactive ring-2 ring-sidebar"
    />
  ) : null;

  if (!statusDot && !unreadDot) return null;
  return (
    <>
      {statusDot}
      {unreadDot}
    </>
  );
}

function DraggedAgentTileOverlay({
  item,
  width,
  prefersReducedMotion,
  motionRef,
  inertiaSnapshotRef,
  mood,
}: {
  item: SidebarPinnedAgentItem;
  width: number | null;
  prefersReducedMotion: boolean;
  motionRef: RefObject<HTMLDivElement | null>;
  inertiaSnapshotRef: MutableRefObject<DragInertiaSnapshot>;
  mood: DragInertiaMood;
}) {
  const sampleModifier = useCallback(
    (sample: Sample, elapsed: number) => applyDragInertiaToSample(sample, inertiaSnapshotRef.current, elapsed),
    [inertiaSnapshotRef],
  );
  const useLiveCharacter = !prefersReducedMotion && !item.agent.appearance?.customAvatarAssetId;

  return (
    <div
      ref={motionRef}
      data-slot="pinned-agent-drag-overlay"
      data-agent-id={item.agent.id}
      data-inertia-mood={prefersReducedMotion ? "reduced" : mood}
      style={{
        width: width ? `${width}px` : undefined,
        transformOrigin: "50% 18%",
      }}
      className={cn(
        "pointer-events-none flex min-w-0 select-none flex-col items-center gap-1 rounded-lg bg-sidebar/95 px-1 pt-2 pb-1.5 text-center text-sidebar-accent-foreground shadow-(--shadow-menu) ring-1 ring-border/70",
        !prefersReducedMotion && "will-change-transform",
      )}
    >
      <span className="relative inline-flex items-center justify-center">
        {useLiveCharacter ? (
          <AgentCharacter
            agent={item.agent}
            size={48}
            state="idle"
            animationGroup="drag-overlay"
            facing="right"
            followCursor={false}
            followRotation={false}
            sampleModifier={sampleModifier}
          />
        ) : (
          <AgentAvatar agent={item.agent} size={48} />
        )}
        <AgentTileStatusDot item={item} />
      </span>
      <span className="w-full truncate text-(length:--text-micro) font-medium leading-tight">
        {item.agent.name}
      </span>
    </div>
  );
}

function SortableAgentGridTile({
  ref,
  item,
  canPin,
  canPinMore,
  touchMode,
  editMode,
  isAnyDragging,
  disableLayoutAnimation,
  justDropped,
  prefersReducedMotion,
  idleSettleMs,
  tileScale,
  sortableTransition,
  tileTransition,
  exitTransition,
  shouldSuppressClick,
  onPin,
  onUnpin,
  onNavigate,
}: {
  ref?: Ref<HTMLDivElement>;
  item: SidebarPinnedAgentItem;
  canPin: boolean;
  canPinMore: boolean;
  touchMode: boolean;
  editMode: boolean;
  isAnyDragging: boolean;
  disableLayoutAnimation: boolean;
  justDropped: boolean;
  prefersReducedMotion: boolean;
  idleSettleMs: number;
  tileScale: number;
  sortableTransition: { duration: number; easing: string } | null;
  tileTransition: Transition;
  exitTransition: Transition;
  shouldSuppressClick: () => boolean;
  onPin: (key: string) => void;
  onUnpin: (key: string) => void;
  onNavigate: () => void;
}) {
  const isPresent = useIsPresent();
  const itemNumber = useSidebarShortcutNumber(item.key);
  // A tile that is animating out no longer holds its number.
  const shortcutNumber = isPresent ? itemNumber : null;
  const pick = useSidebarShortcutPick(item.key);
  const picked = pick > 0 && isPresent && !prefersReducedMotion;
  const canDrag = canPin && item.isPinned && isPresent && (!touchMode || editMode);
  const [menuOpen, setMenuOpen] = useState(false);
  const longPress = useTouchLongPress({
    enabled: touchMode && !editMode && isPresent && !isAnyDragging,
    onLongPress: () => setMenuOpen(true),
  });
  const [prevRunning, setPrevRunning] = useState(item.isRunning);
  const [settlingToIdle, setSettlingToIdle] = useState(false);
  const sortable = useSortable({
    id: item.key,
    disabled: !canDrag,
    transition: sortableTransition,
  });
  const canAnimateCharacter = !prefersReducedMotion && !item.agent.appearance?.customAvatarAssetId && !sortable.isDragging;
  const justStoppedRunning = canAnimateCharacter && prevRunning && !item.isRunning;

  if (prevRunning !== item.isRunning) {
    setPrevRunning(item.isRunning);
    if (justStoppedRunning) {
      setSettlingToIdle(true);
    } else if (item.isRunning || !canAnimateCharacter) {
      setSettlingToIdle(false);
    }
  }

  useEffect(() => {
    if (!canAnimateCharacter || item.isRunning) {
      setSettlingToIdle(false);
      return;
    }

    if (!settlingToIdle) return;

    const timer = window.setTimeout(() => {
      setSettlingToIdle(false);
    }, idleSettleMs);
    return () => window.clearTimeout(timer);
  }, [canAnimateCharacter, idleSettleMs, item.isRunning, settlingToIdle]);

  const useLiveWorkingCharacter = canAnimateCharacter && (item.isRunning || settlingToIdle || justStoppedRunning);
  const setWrapperRef = useCallback(
    (node: HTMLDivElement | null) => {
      sortable.setNodeRef(node);
      if (typeof ref === "function") {
        ref(node);
      } else if (ref) {
        ref.current = node;
      }
    },
    [sortable.setNodeRef, ref],
  );

  const sortableTransform = CSS.Transform.toString(sortable.transform);
  const style: CSSProperties | undefined =
    isAnyDragging && (sortableTransform || sortable.transition)
      ? {
          transform: sortableTransform,
          transition: prefersReducedMotion ? undefined : sortable.transition,
        }
      : undefined;

  return (
    <motion.div
      ref={setWrapperRef}
      layout={disableLayoutAnimation ? false : "position"}
      initial={prefersReducedMotion ? false : { opacity: 0, scale: tileScale }}
      animate={{ opacity: 1, scale: 1 }}
      exit={
        prefersReducedMotion
          ? { opacity: 0, transition: { duration: 0 } }
          : { opacity: 0, scale: tileScale, transition: exitTransition }
      }
      transition={tileTransition}
      style={style}
      data-slot="pinned-agent-tile-wrapper"
      data-agent-id={item.agent.id}
      data-pinned={item.isPinned ? "true" : "false"}
      data-exiting={isPresent ? undefined : "true"}
      data-just-dropped={justDropped ? "true" : undefined}
      aria-hidden={isPresent ? undefined : true}
      inert={!isPresent || undefined}
      {...(canDrag ? sortable.attributes : undefined)}
      {...(canDrag ? sortable.listeners : undefined)}
      onDragStartCapture={canDrag ? (event) => event.preventDefault() : undefined}
      className={cn(
        "group/agent-tile relative min-w-0",
        canDrag && "select-none",
        touchMode && "touch-no-callout",
        !isPresent && "pointer-events-none",
        justDropped && !prefersReducedMotion && "pinned-agent-tile-settle",
      )}
    >
      <div
        data-slot="pinned-agent-tile-surface"
        className={cn(
          "relative",
          sortable.isDragging && "rounded-lg bg-sidebar-accent/40 opacity-25",
        )}
      >
        <NavLink
          to={item.to}
          draggable={false}
          onPointerDown={longPress.onPointerDown}
          onPointerMove={longPress.onPointerMove}
          onPointerUp={longPress.onPointerUp}
          onPointerCancel={longPress.onPointerCancel}
          onContextMenu={longPress.onContextMenu}
          onClick={(event) => {
            if (!isPresent || shouldSuppressClick() || longPress.consumeLongPressClick()) {
              event.preventDefault();
              return;
            }
            onNavigate();
          }}
          data-slot={isPresent ? "pinned-agent-tile" : "pinned-agent-tile-exiting"}
          data-agent-id={item.agent.id}
          data-working={item.isRunning ? "true" : undefined}
          {...sidebarShortcutLinkProps(shortcutNumber)}
          className={cn(
            "relative flex w-full min-w-0 flex-col items-center gap-1 rounded-lg px-1 pt-2 pb-1.5 text-center text-muted-foreground transition-colors outline-none hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-ring aria-[current=page]:bg-sidebar-accent aria-[current=page]:text-sidebar-accent-foreground aria-[current=page]:ring-1 aria-[current=page]:ring-border",
            touchMode && "touch-no-callout",
            canDrag && isAnyDragging && "cursor-grabbing",
          )}
        >
          <span
            className={cn(
              "relative inline-flex items-center justify-center",
              picked && "pinned-agent-picked-hop",
              picked && pick % 2 === 0 && "pinned-agent-picked-hop-again",
            )}
            data-working-animated={useLiveWorkingCharacter ? "true" : undefined}
          >
            <span
              data-slot={item.isRunning ? "pinned-agent-working-glow" : undefined}
              className={cn(
                "inline-flex items-center justify-center",
                item.isRunning && "pinned-agent-working-character",
              )}
            >
              {useLiveWorkingCharacter ? (
                <AgentCharacter
                  agent={item.agent}
                  size={48}
                  state={picked ? "success" : item.isRunning ? "working" : "idle"}
                  workingSeed={item.agent.id}
                  animationGroup="sidebar-grid"
                  facing="right"
                  transitionStates={true}
                  followCursor={false}
                  followRotation={false}
                />
              ) : (
                <AgentAvatar agent={item.agent} size={48} pose={picked ? "success" : "rest"} />
              )}
            </span>
            <AgentTileStatusDot item={item} />
          </span>
          <span className="w-full truncate text-(length:--text-micro) font-medium leading-tight">
            {item.agent.name}
          </span>
        </NavLink>

      {!isAnyDragging && <SidebarShortcutHint number={shortcutNumber} className="peer absolute right-0.5 top-0.5 z-10" />}

      {!isAnyDragging && isPresent && (
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-slot="pinned-agent-tile-menu-trigger"
              aria-label={`Open actions for ${item.agent.name}`}
              title={`Actions for ${item.agent.name}`}
              tabIndex={touchMode && !editMode && !menuOpen ? -1 : undefined}
              onPointerDown={(event) => event.stopPropagation()}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
              className={cn(
                "absolute right-0.5 top-0.5 flex size-5 items-center justify-center rounded-full bg-sidebar/90 text-muted-foreground transition-opacity hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:opacity-100 data-[state=open]:pointer-events-auto peer-data-[slot=sidebar-shortcut-hint]:invisible",
                touchMode
                  ? editMode
                    ? "opacity-100 pointer-events-auto"
                    : "opacity-0 pointer-events-none"
                  : "opacity-0 focus-visible:opacity-100 group-hover/agent-tile:opacity-100 group-focus-within/agent-tile:opacity-100",
              )}
            >
              <MoreVertical aria-hidden className="size-3" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            side="bottom"
            className="w-44"
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onFocusOutside={(event) => {
              if (longPress.isSuppressingClick()) {
                event.preventDefault();
              }
            }}
          >
            <DropdownMenuItem asChild>
              <Link to={agentUrl(item.agent)} onClick={onNavigate}>
                <User className="size-4" />
                <span>Agent profile</span>
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link to={`${agentUrl(item.agent)}/configuration`} onClick={onNavigate}>
                <Settings className="size-4" />
                <span>Agent settings</span>
              </Link>
            </DropdownMenuItem>
            {canPin && (
              <>
                <DropdownMenuSeparator />
                {item.isPinned ? (
                  <DropdownMenuItem
                    onSelect={() => {
                      onUnpin(item.key);
                    }}
                  >
                    <PinOff className="size-4" />
                    <span>Unpin</span>
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem
                    disabled={!canPinMore}
                    onSelect={() => {
                      if (canPinMore) onPin(item.key);
                    }}
                  >
                    <Pin className="size-4" />
                    <span>{canPinMore ? "Pin" : `Pin (max ${SIDEBAR_PINNED_AGENTS_MAX})`}</span>
                  </DropdownMenuItem>
                )}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {canPinMore && !item.isPinned && !isAnyDragging && isPresent && (!touchMode || editMode) && (
        <button
          type="button"
          aria-label={`Pin ${item.agent.name}`}
          title={`Pin ${item.agent.name}`}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onPin(item.key);
          }}
          className={cn(
            "absolute left-0.5 top-0.5 flex size-5 items-center justify-center rounded-full bg-sidebar/90 text-muted-foreground transition-opacity hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            touchMode && editMode
              ? "opacity-100 pointer-events-auto"
              : "opacity-0 focus-visible:opacity-100 group-hover/agent-tile:opacity-100 group-focus-within/agent-tile:opacity-100",
          )}
        >
          <Pin aria-hidden className="size-3" />
        </button>
      )}
      </div>
    </motion.div>
  );
}

function PinAgentFlyout({
  availableAgents,
  onPin,
  trigger,
  isMobile,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
}: {
  availableAgents: readonly Agent[];
  onPin: (pinKey: string) => void;
  trigger: React.ReactNode;
  isMobile: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      controlledOnOpenChange?.(next);
    },
    [controlledOpen, controlledOnOpenChange],
  );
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

function PinAgentGridAddTile({
  ref,
  availableAgents,
  onPin,
  isMobile,
  open,
  onOpenChange,
  disableLayoutAnimation,
  prefersReducedMotion,
  tileScale,
  tileTransition,
  exitTransition,
}: {
  ref?: Ref<HTMLDivElement>;
  availableAgents: readonly Agent[];
  onPin: (agentKey: string) => void;
  isMobile: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disableLayoutAnimation: boolean;
  prefersReducedMotion: boolean;
  tileScale: number;
  tileTransition: Transition;
  exitTransition: Transition;
}) {
  const isPresent = useIsPresent();
  return (
    <motion.div
      ref={ref}
      layout={disableLayoutAnimation ? false : "position"}
      initial={prefersReducedMotion ? false : { opacity: 0, scale: tileScale }}
      animate={{ opacity: 1, scale: 1 }}
      exit={
        prefersReducedMotion
          ? { opacity: 0, transition: { duration: 0 } }
          : { opacity: 0, scale: tileScale, transition: exitTransition }
      }
      transition={tileTransition}
      data-slot="pin-agent-tile"
      data-exiting={isPresent ? undefined : "true"}
      aria-hidden={isPresent ? undefined : true}
      inert={!isPresent || undefined}
      className={cn("min-w-0", !isPresent && "pointer-events-none")}
    >
      <PinAgentFlyout
        availableAgents={availableAgents}
        onPin={onPin}
        isMobile={isMobile}
        open={open}
        onOpenChange={onOpenChange}
        trigger={
          <button
            type="button"
            aria-label="Pin agent"
            title="Pin agent"
            className="flex w-full min-w-0 flex-col items-center gap-1 rounded-lg px-1 pt-2 pb-1.5 text-center text-muted-foreground opacity-0 transition motion-reduce:transition-none outline-none hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/agent-grid:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"
          >
            <span
              data-slot="pin-agent-tile-silhouette"
              className="relative inline-flex size-12 items-center justify-center"
            >
              <CliptoonAddSilhouette />
              <Plus
                aria-hidden
                className={cn("relative size-4", uiRefresh && "translate-x-px translate-y-0.5")}
              />
            </span>
            <span className="w-full truncate text-(length:--text-micro) font-medium leading-tight">
              Add
            </span>
          </button>
        }
      />
    </motion.div>
  );
}

export function SidebarPinnedAgentGrid({
  items,
  availableAgents,
  canPin,
  canPinMore,
  touchMode,
  editMode = false,
  onPin,
  onUnpin,
  onReorder,
}: {
  items: readonly SidebarPinnedAgentItem[];
  availableAgents: readonly Agent[];
  canPin: boolean;
  canPinMore?: boolean;
  touchMode?: boolean;
  editMode?: boolean;
  onPin: (pinKey: string) => void;
  onUnpin: (pinKey: string) => void;
  onReorder: (orderedAgentKeys: string[]) => void;
}) {
  const { isMobile, setSidebarOpen } = useSidebar();
  const isCoarsePointer = useCoarsePointer();
  const resolvedTouchMode = touchMode ?? (isMobile || isCoarsePointer);
  const prefersReducedMotion = usePrefersReducedMotion();
  const motionTiming = useMemo(() => readGridMotionTiming(), []);
  const sortableTransition = useMemo(
    () => (prefersReducedMotion ? null : { duration: motionTiming.baseMs, easing: motionTiming.easeOutExpo }),
    [prefersReducedMotion, motionTiming.baseMs, motionTiming.easeOutExpo],
  );
  const dropAnimation = useMemo<DropAnimation | null>(
    () =>
      prefersReducedMotion
        ? null
        : {
            duration: motionTiming.baseMs,
            easing: motionTiming.easeOutExpo,
            sideEffects: DROP_ANIMATION_SIDE_EFFECTS,
          },
    [prefersReducedMotion, motionTiming.baseMs, motionTiming.easeOutExpo],
  );
  const tileTransition = useMemo<Transition>(
    () =>
      prefersReducedMotion
        ? { duration: 0 }
        : {
            duration: motionTiming.baseMs / 1000,
            ease: motionTiming.easeOutExpoTuple,
            layout: {
              duration: motionTiming.baseMs / 1000,
              ease: motionTiming.easeOutExpoTuple,
            },
          },
    [prefersReducedMotion, motionTiming.baseMs, motionTiming.easeOutExpoTuple],
  );
  const exitTransition = useMemo<Transition>(
    () =>
      prefersReducedMotion
        ? { duration: 0 }
        : {
            duration: motionTiming.fastMs / 1000,
            ease: motionTiming.easeStandardTuple,
          },
    [prefersReducedMotion, motionTiming.fastMs, motionTiming.easeStandardTuple],
  );
  const [wasNonEmpty, setWasNonEmpty] = useState(items.length > 0);
  if (items.length > 0 && !wasNonEmpty) {
    setWasNonEmpty(true);
  } else if (items.length === 0 && wasNonEmpty && prefersReducedMotion) {
    setWasNonEmpty(false);
  }
  const handleExitComplete = useCallback(() => {
    if (items.length === 0) {
      setWasNonEmpty(false);
    }
  }, [items.length]);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const handleNavigate = useCallback(() => {
    if (isMobile) setSidebarOpen(false);
  }, [isMobile, setSidebarOpen]);
  const [visibleCount, setVisibleCount] = useState(PINNED_AGENT_GRID_PAGE_SIZE);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [activeDragKey, setActiveDragKey] = useState<string | null>(null);
  const [activeDragWidth, setActiveDragWidth] = useState<number | null>(null);
  const [justDroppedKey, setJustDroppedKey] = useState<string | null>(null);
  const [inertiaMood, setInertiaMood] = useState<DragInertiaMood>("lifted");

  const suppressClickRef = useRef(false);
  const postDragClickCleanupRef = useRef<(() => void) | null>(null);
  const dropSettleTimerRef = useRef<number | null>(null);
  const inertiaTrackerRef = useRef<DragInertiaTracker>(new DragInertiaTracker());
  const inertiaSnapshotRef = useRef<DragInertiaSnapshot>(createNeutralDragInertiaSnapshot());
  const overlayMotionRef = useRef<HTMLDivElement | null>(null);

  const handleScroll = useScrollbarWhileScrolling();
  const visibleItems = useMemo(() => items.slice(0, visibleCount), [items, visibleCount]);
  const remainingItemCount = Math.max(0, items.length - visibleItems.length);
  const pinnedKeys = useMemo(
    () => items.filter((item) => item.isPinned).map((item) => item.key),
    [items],
  );
  const canPinAgent = canPin && (canPinMore ?? pinnedKeys.length < SIDEBAR_PINNED_AGENTS_MAX);
  const handlePin = useCallback(
    (pinKey: string) => {
      if (!canPinAgent) return;
      onPin(pinKey);
    },
    [canPinAgent, onPin],
  );
  const visiblePinnedKeys = useMemo(
    () => visibleItems.filter((item) => item.isPinned).map((item) => item.key),
    [visibleItems],
  );
  const activeDragItem = useMemo(
    () => (activeDragKey ? items.find((item) => item.key === activeDragKey) ?? null : null),
    [activeDragKey, items],
  );

  const applyOverlayTransform = useCallback((snap: DragInertiaSnapshot) => {
    const node = overlayMotionRef.current;
    if (!node) return;
    if (prefersReducedMotion) {
      node.style.transform = "";
      return;
    }
    node.style.transform = `rotate(${snap.tiltDeg.toFixed(2)}deg) scale(${snap.scaleX.toFixed(3)}, ${snap.scaleY.toFixed(3)})`;
  }, [prefersReducedMotion]);

  useEffect(() => {
    if (!activeDragKey || prefersReducedMotion) return;
    let rafId = 0;
    const tick = (now: number) => {
      const snap = inertiaTrackerRef.current.step(now);
      inertiaSnapshotRef.current = snap;
      applyOverlayTransform(snap);
      setInertiaMood((prev) => (prev === snap.mood ? prev : snap.mood));
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [activeDragKey, prefersReducedMotion, applyOverlayTransform]);

  const clearPostDragClickGuard = useCallback(() => {
    const cleanup = postDragClickCleanupRef.current;
    postDragClickCleanupRef.current = null;
    cleanup?.();
    suppressClickRef.current = false;
  }, []);

  const armPostDragClickGuard = useCallback((mode: "dragging" | "settling") => {
    postDragClickCleanupRef.current?.();
    postDragClickCleanupRef.current = null;
    suppressClickRef.current = true;

    if (typeof window === "undefined") {
      if (mode === "settling") suppressClickRef.current = false;
      return;
    }

    let timerId: number | null = null;
    const handleWindowClickCapture = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (mode === "settling") {
        clearPostDragClickGuard();
      }
    };
    const handleNextPointerStart = () => {
      clearPostDragClickGuard();
    };

    window.addEventListener("click", handleWindowClickCapture, { capture: true });
    if (mode === "settling") {
      window.addEventListener("mousedown", handleNextPointerStart, { capture: true, once: true });
      window.addEventListener("touchstart", handleNextPointerStart, { capture: true, once: true });
      timerId = window.setTimeout(clearPostDragClickGuard, POST_DRAG_CLICK_GUARD_MS);
    }

    postDragClickCleanupRef.current = () => {
      window.removeEventListener("click", handleWindowClickCapture, { capture: true });
      window.removeEventListener("mousedown", handleNextPointerStart, { capture: true });
      window.removeEventListener("touchstart", handleNextPointerStart, { capture: true });
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [clearPostDragClickGuard]);

  useEffect(() => {
    if (pickerOpen && (!canPinAgent || availableAgents.length === 0 || items.length === 0)) {
      setPickerOpen(false);
    }
  }, [pickerOpen, canPinAgent, availableAgents.length, items.length]);

  useEffect(() => {
    return () => {
      clearPostDragClickGuard();
      if (dropSettleTimerRef.current !== null) window.clearTimeout(dropSettleTimerRef.current);
    };
  }, [clearPostDragClickGuard]);

  const shouldSuppressClick = useCallback(() => suppressClickRef.current, []);

  function handleDragStart(event: DragStartEvent) {
    armPostDragClickGuard("dragging");
    const key = String(event.active.id);
    setActiveDragKey(key);
    setActiveDragWidth(event.active.rect.current.initial?.width ?? null);
    setJustDroppedKey(null);
    const initial = inertiaTrackerRef.current.reset(performance.now());
    inertiaSnapshotRef.current = initial;
    setInertiaMood(initial.mood);
  }

  function handleDragMove(event: DragMoveEvent) {
    if (prefersReducedMotion) return;
    const snap = inertiaTrackerRef.current.pushDelta(event.delta.x, event.delta.y, performance.now());
    inertiaSnapshotRef.current = snap;
    applyOverlayTransform(snap);
    setInertiaMood((prev) => (prev === snap.mood ? prev : snap.mood));
  }

  function handleDragEnd({ active, over }: DragEndEvent) {
    setActiveDragKey(null);
    setActiveDragWidth(null);
    armPostDragClickGuard("settling");
    if (!over || active.id === over.id) return;
    const from = pinnedKeys.indexOf(String(active.id));
    const to = pinnedKeys.indexOf(String(over.id));
    if (from >= 0 && to >= 0) {
      onReorder(arrayMove(pinnedKeys, from, to));
      if (!prefersReducedMotion) {
        setJustDroppedKey(String(active.id));
        if (dropSettleTimerRef.current !== null) window.clearTimeout(dropSettleTimerRef.current);
        dropSettleTimerRef.current = window.setTimeout(() => {
          setJustDroppedKey(null);
          dropSettleTimerRef.current = null;
        }, motionTiming.settleTotalMs);
      }
    }
  }

  function handleDragCancel() {
    setActiveDragKey(null);
    setActiveDragWidth(null);
    armPostDragClickGuard("settling");
  }

  if (items.length === 0 && !wasNonEmpty) {
    if (!canPinAgent || availableAgents.length === 0) return null;
    return (
      <div className="mx-2 mb-1.5" data-slot="pinned-agent-grid-empty">
        <PinAgentFlyout
          availableAgents={availableAgents}
          onPin={handlePin}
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

  const isAnyDragging = activeDragKey !== null;
  const disableLayoutAnimation = prefersReducedMotion || isAnyDragging || justDroppedKey !== null;
  const isPickerOpen = pickerOpen && canPinAgent && availableAgents.length > 0;
  const showAddTile = shouldShowPinnedAgentGridAddTile(
    visibleItems.length,
    canPinAgent,
    availableAgents.length,
  );
  const mountAddFlyout = showAddTile || isPickerOpen;
  const isExpandedOverflow = visibleItems.length > SIDEBAR_PINNED_AGENTS_MAX;

  return (
    <section
      aria-label="Pinned agents"
      data-slot="pinned-agent-grid"
      data-dragging={isAnyDragging ? "true" : undefined}
      className="group/agent-grid mx-2 mb-2 flex flex-col"
    >
      <div
        className={isExpandedOverflow ? "max-h-(--sidebar-pinned-agent-grid-overflow-max-height) overflow-y-auto scrollbar-while-scrolling" : undefined}
        onScroll={isExpandedOverflow ? handleScroll : undefined}
      >
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={handleDragStart}
          onDragMove={handleDragMove}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
          <SortableContext items={visiblePinnedKeys} strategy={rectSortingStrategy}>
            <LayoutGroup id="sidebar-pinned-agent-grid">
              <div className="relative grid grid-cols-(--sidebar-pinned-agent-grid-cols) gap-1">
                <AnimatePresence initial={false} mode="popLayout" onExitComplete={handleExitComplete}>
                  {visibleItems.map((item) => (
                    <SortableAgentGridTile
                      key={item.key}
                      item={item}
                      canPin={canPin}
                      canPinMore={canPinAgent}
                      touchMode={resolvedTouchMode}
                      editMode={editMode}
                      isAnyDragging={isAnyDragging}
                      disableLayoutAnimation={disableLayoutAnimation}
                      justDropped={justDroppedKey === item.key}
                      prefersReducedMotion={prefersReducedMotion}
                      idleSettleMs={motionTiming.fastMs}
                      tileScale={motionTiming.tileScale}
                      sortableTransition={sortableTransition}
                      tileTransition={tileTransition}
                      exitTransition={exitTransition}
                      shouldSuppressClick={shouldSuppressClick}
                      onPin={handlePin}
                      onUnpin={onUnpin}
                      onNavigate={handleNavigate}
                    />
                  ))}
                  {mountAddFlyout && (
                    <PinAgentGridAddTile
                      key="pin-agent-tile"
                      availableAgents={availableAgents}
                      onPin={handlePin}
                      isMobile={isMobile}
                      open={isPickerOpen}
                      onOpenChange={setPickerOpen}
                      disableLayoutAnimation={disableLayoutAnimation}
                      prefersReducedMotion={prefersReducedMotion}
                      tileScale={motionTiming.tileScale}
                      tileTransition={tileTransition}
                      exitTransition={exitTransition}
                    />
                  )}
                </AnimatePresence>
              </div>
            </LayoutGroup>
          </SortableContext>
          {typeof document !== "undefined"
            ? createPortal(
                <DragOverlay
                  adjustScale={false}
                  dropAnimation={dropAnimation}
                  className="pointer-events-none z-50"
                >
                  {activeDragItem ? (
                    <DraggedAgentTileOverlay
                      item={activeDragItem}
                      width={activeDragWidth}
                      prefersReducedMotion={prefersReducedMotion}
                      motionRef={overlayMotionRef}
                      inertiaSnapshotRef={inertiaSnapshotRef}
                      mood={inertiaMood}
                    />
                  ) : null}
                </DragOverlay>,
                document.body,
              )
            : null}
        </DndContext>
        {remainingItemCount > 0 && (
          <button
            type="button"
            data-slot="pinned-agent-grid-show-more"
            onClick={() => setVisibleCount((count) => count + PINNED_AGENT_GRID_PAGE_SIZE)}
            className="mt-1 flex w-full items-center justify-center rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Show more ({remainingItemCount} remaining)
          </button>
        )}
      </div>
    </section>
  );
}
