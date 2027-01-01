import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import type { Agent } from "@paperclipai/shared";
import {
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  Clock,
  GripHorizontal,
  Minus,
  RotateCcw,
  X,
} from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { MarkdownBody } from "@/components/MarkdownBody";
import { TaskChatMarker } from "@/components/task-chat/TaskChatMarker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useComposerSubmit } from "@/hooks/useComposerSubmitKey";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { SentFromContextBadge } from "./SentFromContextBadge";
import type { MinichatMessage, MinichatPageContext } from "./types";

const MOBILE_MEDIA_QUERY = "(max-width: 767px)";

function isMobileViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
  }
  return window.innerWidth < 768;
}

function readCssNumberToken(name: string, fallback: number): number {
  if (typeof window === "undefined") return fallback;
  const raw = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readCssPxToken(name: string, fallbackPx: number): number {
  if (typeof window === "undefined") return fallbackPx;
  const raw = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!raw) return fallbackPx;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) return fallbackPx;
  if (raw.endsWith("rem")) {
    const rootFontSize = Number.parseFloat(
      window.getComputedStyle(document.documentElement).fontSize,
    );
    return parsed * (Number.isFinite(rootFontSize) ? rootFontSize : 16);
  }
  return parsed;
}

export interface MinichatWindowProps {
  open: boolean;
  minimized: boolean;
  agents: Agent[];
  activeAgentId: string;
  onSelectAgent: (agentId: string) => void;
  context: MinichatPageContext;
  messages: MinichatMessage[];
  onSendMessage: (body: string) => void;
  onRetryMessage?: (
    messageId: string,
    payload: NonNullable<MinichatMessage["retryPayload"]>,
  ) => void;
  onRetryLoad?: () => void;
  onMinimizeChange: (minimized: boolean) => void;
  onClose: () => void;
  /** Real route href for "Open in full chat" (renders a real `<Link>`). */
  fullChatHref?: string;
  /** Optional working/thinking state for the active agent. */
  isAgentWorking?: boolean;
  chatStatus?: ReactNode;
  /** Loading state while ensuring/fetching the standing chat thread. */
  loading?: boolean;
  /** Sending state while posting a message. */
  sending?: boolean;
  /** Optional inline error message (load or send failure). */
  error?: string | null;
  /** Unread counts by agent ID shown in the agent picker. */
  unreadByAgentId?: ReadonlyMap<string, number>;
  /** Recently chatted agent IDs, most recent first. */
  recentAgentIds?: readonly string[];
  /** Controlled drag offset relative to default top-right placement. */
  offset?: { x: number; y: number };
  /** Callback when drag offset changes (persists position across navigation). */
  onOffsetChange?: (offset: { x: number; y: number }) => void;
  /** Initial position offset when uncontrolled. */
  initialOffset?: { x: number; y: number };
  /** CSS positioning strategy: `"fixed"` for live app, `"absolute"` for preview canvases. */
  positioning?: "fixed" | "absolute";
  /** Force the inline agent picker open (useful for Storybook review states). */
  initialPickerOpen?: boolean;
  /** Force the first message's "Sent from ..." metadata popover open for review. */
  initialHoverDetailsOpen?: boolean;
  /** Optional suggested prompt shown as a quick-fill chip when composer is empty. */
  suggestedPrompt?: string;
  /** Force reduced motion for Storybook comparison. */
  reducedMotion?: boolean;
  /** Bounding container ref to clamp dragging within a preview canvas. */
  boundsRef?: React.RefObject<HTMLDivElement | null>;
}

export function MinichatWindow({
  open,
  minimized,
  agents,
  activeAgentId,
  onSelectAgent,
  context,
  messages,
  onSendMessage,
  onRetryMessage,
  onRetryLoad,
  onMinimizeChange,
  onClose,
  fullChatHref,
  isAgentWorking = false,
  chatStatus,
  loading = false,
  sending = false,
  error = null,
  unreadByAgentId,
  recentAgentIds = [],
  offset: controlledOffset,
  onOffsetChange,
  initialOffset = { x: 0, y: 0 },
  positioning = "fixed",
  initialPickerOpen = false,
  initialHoverDetailsOpen = false,
  suggestedPrompt,
  reducedMotion = false,
  boundsRef,
}: MinichatWindowProps) {
  const [pickerOpen, setPickerOpen] = useState(initialPickerOpen);
  const [draft, setDraft] = useState("");
  const [uncontrolledOffset, setUncontrolledOffset] = useState(initialOffset);
  const [isDragging, setIsDragging] = useState(false);

  const offset = controlledOffset ?? uncontrolledOffset;
  const setOffset = useCallback(
    (next: { x: number; y: number }) => {
      if (onOffsetChange) {
        onOffsetChange(next);
      } else {
        setUncontrolledOffset(next);
      }
    },
    [onOffsetChange],
  );

  const dragOriginRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const activeAgent = useMemo(
    () => agents.find((a) => a.id === activeAgentId) ?? agents[0],
    [agents, activeAgentId],
  );

  const totalOtherUnread = useMemo(() => {
    if (!unreadByAgentId) return 0;
    let total = 0;
    for (const [id, count] of unreadByAgentId.entries()) {
      if (id !== activeAgent?.id) total += count;
    }
    return total;
  }, [unreadByAgentId, activeAgent?.id]);

  const isRepositioned = Math.abs(offset.x) > 4 || Math.abs(offset.y) > 4;

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages.length, isAgentWorking, open, minimized]);

  const clampOffset = useCallback(
    (nextX: number, nextY: number) => {
      const container = boundsRef?.current;
      const viewportWidth =
        container?.clientWidth ?? window.visualViewport?.width ?? window.innerWidth;
      const viewportHeight =
        container?.clientHeight ?? window.visualViewport?.height ?? window.innerHeight;
      const safeInset = readCssPxToken("--minichat-inset", 16);
      const tokenWidth = readCssPxToken("--minichat-width", 388);
      const tokenHeight = readCssPxToken("--minichat-height", 516);
      const measuredW = panelRef.current?.offsetWidth;
      const measuredH = panelRef.current?.offsetHeight;
      const panelW =
        measuredW && measuredW > 0
          ? measuredW
          : minimized
            ? Math.min(tokenWidth, viewportWidth - safeInset * 2)
            : Math.min(tokenWidth, Math.max(0, viewportWidth - safeInset * 2));
      const panelH =
        measuredH && measuredH > 0
          ? measuredH
          : minimized
            ? safeInset * 3
            : Math.min(tokenHeight, Math.max(0, viewportHeight - safeInset * 4.5));
      const minX = Math.min(0, -(viewportWidth - panelW - safeInset * 2));
      const maxX = 0;
      const minY = 0;
      const maxY = Math.max(0, viewportHeight - panelH - safeInset * 5);
      return {
        x: Math.min(maxX, Math.max(minX, nextX)),
        y: Math.min(maxY, Math.max(minY, nextY)),
      };
    },
    [boundsRef, minimized],
  );

  // Re-clamp dragged offset immediately on open and whenever the viewport resizes.
  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const reclamp = () => {
      if (isMobileViewport()) {
        if (offset.x !== 0 || offset.y !== 0) {
          setOffset({ x: 0, y: 0 });
        }
        return;
      }
      const clamped = clampOffset(offset.x, offset.y);
      if (clamped.x !== offset.x || clamped.y !== offset.y) {
        setOffset(clamped);
      }
    };
    reclamp();
    window.addEventListener("resize", reclamp);
    window.visualViewport?.addEventListener("resize", reclamp);
    return () => {
      window.removeEventListener("resize", reclamp);
      window.visualViewport?.removeEventListener("resize", reclamp);
    };
  }, [clampOffset, offset.x, offset.y, open, setOffset]);

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || isMobileViewport()) return;
    const target = event.target as HTMLElement;
    if (target.closest("button, a, input, textarea, [data-no-drag='true']")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragOriginRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: offset.x,
      originY: offset.y,
    };
    setIsDragging(true);
  };

  const handleHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragOriginRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    setOffset(clampOffset(drag.originX + dx, drag.originY + dy));
  };

  const handleHeaderPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragOriginRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragOriginRef.current = null;
    setIsDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleSend = () => {
    const trimmed = draft.trim();
    if (!trimmed || sending) return;
    onSendMessage(trimmed);
    setDraft("");
  };

  const submit = useComposerSubmit(handleSend);

  const springTransition = useMemo(
    () =>
      reducedMotion
        ? { duration: 0 }
        : {
            type: "spring" as const,
            stiffness: readCssNumberToken("--minichat-spring-stiffness", 420),
            damping: readCssNumberToken("--minichat-spring-damping", 32),
            mass: readCssNumberToken("--minichat-spring-mass", 0.85),
          },
    [reducedMotion],
  );

  const expoTransition = useMemo(
    () =>
      reducedMotion
        ? { duration: 0 }
        : {
            duration: readCssNumberToken("--minichat-fade-duration", 0.2),
            ease: [0.16, 1, 0.3, 1] as const,
          },
    [reducedMotion],
  );

  const positionClass =
    positioning === "fixed" ? "fixed top-14 right-4 z-50" : "absolute top-14 right-4 z-40";
  const panelSizeClass =
    positioning === "fixed"
      ? "w-[min(var(--minichat-width),calc(100vw-2rem))] h-[min(var(--minichat-height),calc(100dvh-4.5rem))]"
      : "w-[min(var(--minichat-width),calc(100%-2rem))] h-[min(var(--minichat-height),calc(100%-4.5rem))]";

  return (
    <MotionConfig reducedMotion={reducedMotion ? "always" : "user"}>
      <AnimatePresence mode="wait">
        {open && !activeAgent && (error || loading) && (
          <motion.section
            key="minichat-fallback"
            role="dialog"
            aria-label="Minichat"
            data-testid="minichat-window"
            initial={{ opacity: 0, scale: 0.96, x: offset.x, y: offset.y - 10 }}
            animate={{ opacity: 1, scale: 1, x: offset.x, y: offset.y }}
            exit={{ opacity: 0, scale: 0.96, x: offset.x, y: offset.y - 8 }}
            transition={springTransition}
            className={cn(
              positionClass,
              panelSizeClass,
              "flex flex-col overflow-hidden rounded-2xl border border-border bg-background text-foreground shadow-(--shadow-dialog)",
            )}
          >
            <div className="flex items-center justify-between border-b border-border bg-card/80 px-3 py-2">
              <span className="text-label font-label text-foreground">Minichat</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Close Minichat"
                onClick={onClose}
                className="size-7 rounded-md text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-5 text-center">
              {error ? (
                <>
                  <p role="alert" className="text-xs text-destructive">
                    {error}
                  </p>
                  {onRetryLoad && (
                    <Button type="button" variant="outline" size="sm" onClick={onRetryLoad}>
                      Retry
                    </Button>
                  )}
                </>
              ) : (
                <p className="text-xs text-muted-foreground">Loading agents…</p>
              )}
            </div>
          </motion.section>
        )}

        {open && minimized && activeAgent && (
          <motion.div
            key="minichat-pill"
            ref={(node) => {
              panelRef.current = node;
            }}
            data-testid="minichat-pill"
            initial={{ opacity: 0, scale: 0.92, x: offset.x, y: offset.y - 6 }}
            animate={{ opacity: 1, scale: 1, x: offset.x, y: offset.y }}
            exit={{ opacity: 0, scale: 0.92, x: offset.x, y: offset.y - 6 }}
            transition={isDragging ? { duration: 0 } : springTransition}
            className={cn(
              positionClass,
              positioning === "fixed" ? "max-w-[calc(100vw-2rem)]" : "max-w-[calc(100%-2rem)]",
            )}
          >
            <div
              onPointerDown={handleHeaderPointerDown}
              onPointerMove={handleHeaderPointerMove}
              onPointerUp={handleHeaderPointerUp}
              className={cn(
                "flex min-w-0 max-w-full items-center gap-2 rounded-full border border-border bg-popover/95 py-1.5 pr-2 pl-2 text-popover-foreground backdrop-blur-md",
                isDragging
                  ? "md:cursor-grabbing shadow-(--shadow-dialog)"
                  : "md:cursor-grab shadow-(--shadow-menu)",
              )}
            >
              <button
                type="button"
                onClick={() => onMinimizeChange(false)}
                className="flex min-w-0 items-center gap-2 rounded-full pr-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <div className="relative shrink-0">
                  <AgentAvatar agent={activeAgent} size={24} />
                  {isAgentWorking && (
                    <span className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-(--interactive) ring-2 ring-popover animate-pulse" />
                  )}
                </div>
                <div className="flex min-w-0 flex-col leading-tight">
                  <span className="truncate text-xs font-medium text-foreground">
                    {activeAgent.name}
                  </span>
                  <span className="truncate text-(length:--text-micro) text-muted-foreground">
                    {isAgentWorking ? "Working…" : context.kindLabel}
                  </span>
                </div>
              </button>
              {totalOtherUnread > 0 && (
                <Badge variant="ghost" className="count-unread">
                  {totalOtherUnread}
                </Badge>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Close Minichat"
                onClick={onClose}
                className="size-6 rounded-full text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          </motion.div>
        )}

        {open && !minimized && activeAgent && (
          <motion.section
            key="minichat-window"
            ref={(node) => {
              panelRef.current = node;
            }}
            role="dialog"
            aria-label={`Minichat with ${activeAgent.name}`}
            data-testid="minichat-window"
            initial={{ opacity: 0, scale: 0.96, x: offset.x, y: offset.y - 10 }}
            animate={{ opacity: 1, scale: 1, x: offset.x, y: offset.y }}
            exit={{ opacity: 0, scale: 0.96, x: offset.x, y: offset.y - 8 }}
            transition={isDragging ? { duration: 0 } : springTransition}
            className={cn(
              positionClass,
              panelSizeClass,
              "flex max-w-full flex-col overflow-hidden rounded-2xl border border-border bg-background text-foreground",
              isDragging
                ? "shadow-(--shadow-dialog) ring-1 ring-ring/40"
                : "shadow-(--shadow-dialog)",
            )}
          >
            {/* Draggable Header Bar */}
            <div
              data-testid="minichat-drag-handle"
              onPointerDown={handleHeaderPointerDown}
              onPointerMove={handleHeaderPointerMove}
              onPointerUp={handleHeaderPointerUp}
              onDoubleClick={() => {
                if (!isMobileViewport()) setOffset({ x: 0, y: 0 });
              }}
              className={cn(
                "flex min-w-0 select-none items-center justify-between gap-2 border-b border-border bg-card/80 px-2.5 py-2 backdrop-blur-sm",
                isDragging ? "md:cursor-grabbing" : "md:cursor-grab",
              )}
            >
              <div className="flex min-w-0 items-center gap-1">
                <GripHorizontal
                  data-testid="minichat-drag-grip"
                  className="hidden size-3.5 shrink-0 text-muted-foreground/60 md:block"
                  aria-hidden="true"
                />

                {/* Inline Agent Picker */}
                <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      data-testid="minichat-agent-picker-trigger"
                      className={cn(
                        "flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 text-left transition-colors",
                        "hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                        pickerOpen && "bg-selected",
                      )}
                    >
                      <div className="relative shrink-0">
                        <AgentAvatar agent={activeAgent} size={24} />
                        <span
                          className={cn(
                            "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-card",
                            isAgentWorking
                              ? "bg-(--interactive) animate-pulse"
                              : activeAgent.status === "paused"
                                ? "bg-(--warning)"
                                : "bg-(--success)",
                          )}
                        />
                      </div>
                      <div className="flex min-w-0 flex-col leading-tight">
                        <span className="truncate text-label font-label text-foreground">
                          {activeAgent.name}
                        </span>
                        <span className="truncate text-(length:--text-micro) text-muted-foreground">
                          {activeAgent.id === context.defaultAgentId && context.defaultAgentReason
                            ? context.defaultAgentReason
                            : activeAgent.title ?? activeAgent.role}
                        </span>
                      </div>
                      <ChevronDown
                        className={cn(
                          "size-3.5 shrink-0 text-muted-foreground transition-transform",
                          pickerOpen && "rotate-180",
                        )}
                        aria-hidden="true"
                      />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    align="start"
                    sideOffset={6}
                    className="w-72 overflow-hidden rounded-xl border border-border bg-popover p-0 shadow-(--shadow-menu)"
                  >
                    <Command>
                      <CommandInput placeholder="Switch agent…" aria-label="Search agents" />
                      <CommandList className="max-h-64">
                        <CommandEmpty>No matching agents.</CommandEmpty>
                        <CommandGroup heading="Agents">
                          {agents.map((agent) => {
                            const selected = agent.id === activeAgent.id;
                            const unread = unreadByAgentId?.get(agent.id) ?? 0;
                            const isDefault = agent.id === context.defaultAgentId;
                            const isRecent = recentAgentIds[0] === agent.id && !isDefault;
                            return (
                              <CommandItem
                                key={agent.id}
                                value={agent.id}
                                keywords={[agent.name, agent.title ?? "", agent.role]}
                                onSelect={() => {
                                  onSelectAgent(agent.id);
                                  setPickerOpen(false);
                                }}
                                className="flex items-center gap-2.5 px-2.5 py-2"
                              >
                                <AgentAvatar agent={agent} size={24} />
                                <div className="flex min-w-0 flex-1 flex-col">
                                  <span className="truncate text-label font-label text-foreground">
                                    {agent.name}
                                  </span>
                                  <span className="truncate text-(length:--text-micro) text-muted-foreground">
                                    {isDefault
                                      ? context.defaultAgentReason ?? "Page default"
                                      : isRecent
                                        ? "Last chatted"
                                        : agent.title ?? agent.role}
                                  </span>
                                </div>
                                {unread > 0 && (
                                  <Badge variant="ghost" className="count-unread">
                                    {unread}
                                  </Badge>
                                )}
                                {selected && (
                                  <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />
                                )}
                              </CommandItem>
                            );
                          })}
                        </CommandGroup>
                      </CommandList>
                    </Command>
                  </PopoverContent>
                </Popover>
              </div>

              {/* Right Window Controls */}
              <div className="flex shrink-0 items-center gap-0.5">
                {isRepositioned && (
                  <TooltipProvider delayDuration={150}>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label="Reset position to top right"
                          onClick={() => setOffset({ x: 0, y: 0 })}
                          className="hidden size-7 rounded-md text-muted-foreground hover:text-foreground md:inline-flex"
                        >
                          <RotateCcw className="size-3.5" aria-hidden="true" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">Snap back to top right</TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                )}

                <TooltipProvider delayDuration={150}>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      {fullChatHref ? (
                        <Link
                          to={fullChatHref}
                          onClick={onClose}
                          aria-label={`Open full chat with ${activeAgent.name}`}
                          className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          <ArrowUpRight className="size-3.5" aria-hidden="true" />
                        </Link>
                      ) : (
                        <a
                          href={`#/chats/${activeAgent.id}`}
                          onClick={(e) => e.preventDefault()}
                          aria-label={`Open full chat with ${activeAgent.name}`}
                          className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        >
                          <ArrowUpRight className="size-3.5" aria-hidden="true" />
                        </a>
                      )}
                    </TooltipTrigger>
                    <TooltipContent side="bottom">Open in full chat</TooltipContent>
                  </Tooltip>
                </TooltipProvider>

                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Minimize Minichat"
                  onClick={() => onMinimizeChange(true)}
                  className="size-7 rounded-md text-muted-foreground hover:text-foreground"
                >
                  <Minus className="size-3.5" aria-hidden="true" />
                </Button>

                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Close Minichat"
                  onClick={onClose}
                  className="size-7 rounded-md text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>

            {/* Conversation Thread */}
            <div
              ref={scrollRef}
              data-testid="minichat-thread"
              className="min-w-0 flex-1 space-y-3.5 overflow-x-hidden overflow-y-auto px-3.5 py-3.5"
            >
              {loading && messages.length === 0 ? (
                <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                  Loading conversation…
                </div>
              ) : messages.length === 0 && !error ? (
                <div className="flex h-full flex-col items-center justify-center gap-2.5 px-4 text-center">
                  <AgentAvatar agent={activeAgent} size={40} />
                  <div className="min-w-0 max-w-full space-y-1">
                    <p className="break-words text-sm font-medium text-foreground">
                      Ask {activeAgent.name} about {context.entityTitle}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Messages continue in your standing chat with {activeAgent.name}. Page context is sent automatically.
                    </p>
                  </div>
                </div>
              ) : (
                <AnimatePresence initial={false}>
                  {messages.map((msg, idx) => {
                    if (msg.sessionStart) {
                      return <TaskChatMarker key={msg.id} item={{ id: msg.id, kind: "marker", variant: "session_start", label: "New session" }} />;
                    }
                    const isUser = msg.author === "user";
                    return (
                      <motion.div
                        key={msg.id}
                        initial={{ opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={expoTransition}
                        className={cn(
                          "flex min-w-0 max-w-full flex-col gap-1",
                          isUser ? "items-end" : "items-start",
                        )}
                      >
                        {!isUser && (
                          <div className="flex min-w-0 max-w-full items-center gap-1.5 px-0.5">
                            <AgentAvatar agent={activeAgent} size={20} />
                            <span className="truncate text-xs font-medium text-foreground">
                              {activeAgent.name}
                            </span>
                          </div>
                        )}

                        {isUser ? (
                          <div
                            className={cn(
                              "min-w-0 max-w-[85%] whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-2xl rounded-br-(--radius-tail) bg-(--liveness-blue) px-3.5 py-2 text-sm leading-relaxed text-white",
                              msg.optimistic && !msg.failed && "opacity-80",
                              msg.failed && "ring-1 ring-destructive",
                            )}
                          >
                            {msg.body}
                          </div>
                        ) : (
                          <div className="w-full min-w-0 max-w-[94%] space-y-1.5 px-0.5 text-sm leading-relaxed text-foreground">
                            <MarkdownBody className="min-w-0 max-w-full overflow-x-hidden break-words [overflow-wrap:anywhere] text-sm leading-relaxed [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto">
                              {msg.body}
                            </MarkdownBody>
                            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-(length:--text-micro) text-muted-foreground">
                              <span>{msg.timestamp}</span>
                              {msg.workSummary && (
                                <>
                                  <span>·</span>
                                  <span className="inline-flex min-w-0 items-center gap-1 text-(--success)">
                                    <Check className="size-3 shrink-0" aria-hidden="true" />
                                    <span className="truncate text-muted-foreground">{msg.workSummary}</span>
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        )}

                        {isUser && (
                          <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5 pr-0.5">
                            {msg.pageContext && (
                              <SentFromContextBadge
                                context={msg.pageContext}
                                defaultOpen={initialHoverDetailsOpen && idx === 0}
                              />
                            )}
                            {msg.failed ? (
                              <span className="inline-flex items-center gap-1.5 text-(length:--text-micro) text-destructive">
                                <span>Failed to send</span>
                                {msg.retryPayload && onRetryMessage && (
                                  <button
                                    type="button"
                                    onClick={() => onRetryMessage(msg.id, msg.retryPayload!)}
                                    className="font-medium underline hover:opacity-80"
                                  >
                                    Retry
                                  </button>
                                )}
                              </span>
                            ) : (
                              <span className="text-(length:--text-micro) text-muted-foreground">
                                {msg.optimistic ? "Sending…" : msg.timestamp}
                              </span>
                            )}
                          </div>
                        )}
                      </motion.div>
                    );
                  })}
                </AnimatePresence>
              )}

              {isAgentWorking && (
                <motion.div
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={expoTransition}
                  className="flex flex-col items-start gap-1"
                >
                  <div className="flex items-center gap-1.5 px-0.5">
                    <AgentAvatar agent={activeAgent} size={20} />
                    <span className="text-xs font-medium text-foreground">
                      {activeAgent.name}
                    </span>
                    <span className="inline-flex items-center gap-1 text-(length:--text-micro) text-(--info)">
                      <Clock className="size-3 animate-spin" aria-hidden="true" />
                      <span>Working…</span>
                    </span>
                  </div>
                  <div className="flex items-center gap-1 rounded-xl bg-muted/60 px-3 py-2">
                    <span className="size-1.5 animate-bounce rounded-full bg-muted-foreground/70 [animation-delay:0ms]" />
                    <span className="size-1.5 animate-bounce rounded-full bg-muted-foreground/70 [animation-delay:120ms]" />
                    <span className="size-1.5 animate-bounce rounded-full bg-muted-foreground/70 [animation-delay:240ms]" />
                  </div>
                </motion.div>
              )}

              {error && (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-danger-surface px-3 py-2 text-xs text-destructive"
                >
                  <span>{error}</span>
                  {onRetryLoad && (
                    <button
                      type="button"
                      onClick={onRetryLoad}
                      className="shrink-0 font-medium underline hover:opacity-80"
                    >
                      Retry
                    </button>
                  )}
                </div>
              )}
            </div>

            {chatStatus}

            {/* Composer Dock */}
            <div className="min-w-0 border-t border-border/70 bg-background px-3 pt-2.5 pb-3">
              {suggestedPrompt && !draft && (
                <div className="mb-1.5 flex justify-end">
                  <button
                    type="button"
                    onClick={() => setDraft(suggestedPrompt)}
                    className="shrink-0 text-(length:--text-micro) text-(--info) hover:underline"
                  >
                    Try example
                  </button>
                </div>
              )}

              {/* Composer Shell */}
              <div className="flex min-w-0 items-end gap-2 rounded-2xl border border-border bg-(--composer-surface,var(--card)) px-3 py-2 shadow-(--shadow-task-composer) focus-within:border-ring">
                <textarea
                  rows={1}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={submit.onKeyDown}
                  placeholder={`Message ${activeAgent.name}…`}
                  aria-label={`Message ${activeAgent.name}`}
                  className="max-h-24 min-h-6 min-w-0 flex-1 resize-none bg-transparent text-sm leading-6 text-foreground placeholder:text-muted-foreground focus:outline-none"
                />
                <Button
                  type="button"
                  size="icon-xs"
                  disabled={!draft.trim() || sending}
                  onClick={handleSend}
                  aria-label="Send message"
                  title={`Send (${submit.shortcutLabel})`}
                  className="size-7 shrink-0 rounded-full bg-primary text-primary-foreground hover:bg-(--primary-hover) disabled:opacity-40"
                >
                  <ArrowUp className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>
          </motion.section>
        )}
      </AnimatePresence>
    </MotionConfig>
  );
}
