import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import type { Agent, AttentionItem } from "@paperclipai/shared";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useScrollbarWhileScrolling } from "@/components/side-panel";
import { Button } from "@/components/ui/button";
import { coordinatorCardTitle } from "@/lib/coordinator-attention";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";

const LIST_WIDTH_STORAGE_KEY = "paperclip:decision-inbox:list-width:v1";
const DEFAULT_LIST_WIDTH = 360;
const MIN_LIST_WIDTH = 260;
const MAX_LIST_WIDTH = 640;
const MIN_DETAIL_WIDTH = 380;

function clampListWidth(width: number, containerWidth?: number): number {
  const maxForContainer = containerWidth && containerWidth > 0
    ? Math.max(MIN_LIST_WIDTH, Math.min(MAX_LIST_WIDTH, containerWidth - MIN_DETAIL_WIDTH))
    : MAX_LIST_WIDTH;
  return Math.round(Math.max(MIN_LIST_WIDTH, Math.min(maxForContainer, width)));
}

function readStoredListWidth(): number {
  try {
    const raw = window.localStorage.getItem(LIST_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_LIST_WIDTH;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampListWidth(parsed) : DEFAULT_LIST_WIDTH;
  } catch {
    return DEFAULT_LIST_WIDTH;
  }
}

function writeStoredListWidth(width: number) {
  try {
    window.localStorage.setItem(LIST_WIDTH_STORAGE_KEY, String(width));
  } catch {
    // Ignore storage errors (private browsing / quota).
  }
}

function resolveRowSender(
  item: AttentionItem,
  agentMap?: ReadonlyMap<string, Agent>,
  agentByName?: ReadonlyMap<string, Agent>,
) {
  const requester = item.requester;
  const agent =
    requester?.kind === "agent"
      ? agentMap?.get(requester.id)
      : item.originAgentName
        ? agentByName?.get(item.originAgentName)
        : undefined;
  const agentName =
    requester?.kind === "agent"
      ? (requester.name ?? agent?.name ?? item.originAgentName)
      : (item.originAgentName ?? agent?.name);
  const label = agentName ?? item.project?.name ?? "Decision";
  return {
    label,
    agent: agentName ? (agent ?? { id: requester?.kind === "agent" ? requester.id : undefined, name: agentName }) : null,
  };
}

export function DecisionInboxColumns({
  groups,
  selectedId,
  select,
  renderCard,
  settlingIds,
  more,
  agentMap,
}: {
  groups: { label: string; items: AttentionItem[] }[];
  selectedId: string | null;
  select: (id: string | null) => void;
  renderCard: (item: AttentionItem) => ReactNode;
  settlingIds: ReadonlySet<string>;
  more: ReactNode;
  agentMap?: ReadonlyMap<string, Agent>;
}) {
  const items = groups.flatMap((group) => group.items);
  const index = items.findIndex((item) => item.id === selectedId);
  const currentIndex = Math.max(index, 0);
  const current = items[currentIndex];
  const containerRef = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLButtonElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const [edited, setEdited] = useState(() => new Set<string>());
  const [collapsedGroups, setCollapsedGroups] = useState(() => new Set<string>());
  const [listWidth, setListWidth] = useState<number>(readStoredListWidth);
  const [containerWidth, setContainerWidth] = useState<number | undefined>(undefined);
  const [resizing, setResizing] = useState(false);
  const dragState = useRef<{ startX: number; startWidth: number; latestWidth: number } | null>(null);
  const handleListScroll = useScrollbarWhileScrolling<HTMLElement>();

  const agentByName = useMemo(() => {
    const map = new Map<string, Agent>();
    if (!agentMap) return map;
    for (const agent of agentMap.values()) {
      if (agent.name && !map.has(agent.name)) map.set(agent.name, agent);
    }
    return map;
  }, [agentMap]);

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const syncWidth = () => {
      const next = node.clientWidth;
      if (next > 0) setContainerWidth((prev) => (prev === next ? prev : next));
    };
    syncWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncWidth);
    observer.observe(node);
    return () => observer.disconnect();
  }, [current !== undefined]);

  const effectiveListWidth = clampListWidth(listWidth, containerWidth);

  function keepDraft(id: string) {
    if (!edited.has(id)) setEdited(prev => new Set(prev).add(id));
  }

  function toggleGroup(label: string) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  }

  const updateWidth = useCallback((nextWidth: number, persist = false) => {
    const clamped = clampListWidth(nextWidth, containerRef.current?.clientWidth || containerWidth);
    setListWidth(clamped);
    if (persist) writeStoredListWidth(clamped);
    return clamped;
  }, [containerWidth]);

  const handleResizePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragState.current = { startX: event.clientX, startWidth: effectiveListWidth, latestWidth: effectiveListWidth };
    setResizing(true);
  }, [effectiveListWidth]);

  const handleResizePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragState.current) return;
    const delta = event.clientX - dragState.current.startX;
    dragState.current.latestWidth = updateWidth(dragState.current.startWidth + delta, false);
  }, [updateWidth]);

  const handleResizePointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragState.current) return;
    const finalWidth = dragState.current.latestWidth;
    dragState.current = null;
    setResizing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    writeStoredListWidth(finalWidth);
  }, []);

  useEffect(() => {
    row.current?.scrollIntoView?.({ block: "nearest" });
    if (detail.current) detail.current.scrollTop = 0;
    if (back.current?.getClientRects().length) detail.current?.scrollIntoView?.({ block: "start" });
  }, [current?.id, selectedId]);
  if (!current) return null;

  return (
    <div
      ref={containerRef}
      data-decision-columns
      style={{ "--inbox-list-width": `${effectiveListWidth}px` } as CSSProperties}
      className={cn(
        "@container flex h-full min-h-0 w-full flex-1 flex-col border-t border-border/60",
        resizing && "select-none",
      )}
    >
      <div className="grid h-full min-h-0 flex-1 min-w-0 @3xl:grid-cols-[var(--inbox-list-width)_minmax(0,1fr)]">
        <div
          className={cn(
            "relative flex h-full min-h-0 min-w-0 flex-col bg-background @3xl:flex",
            index >= 0 && "hidden",
          )}
        >
          <nav
            aria-label="Decision list"
            onScroll={handleListScroll}
            className="scrollbar-while-scrolling min-h-0 flex-1 overflow-y-auto"
          >
            {groups.map(({ label, items: rows }, groupIndex) => {
              const collapsed = Boolean(label) && collapsedGroups.has(label);
              return (
                <div key={label || `group-${groupIndex}`}>
                  {label ? (
                    <button
                      type="button"
                      aria-expanded={!collapsed}
                      data-decision-group-header={label}
                      onClick={() => toggleGroup(label)}
                      className="sticky top-0 z-10 flex w-full items-center gap-2 border-b border-border/50 bg-background/95 px-3 py-2.5 text-left text-base font-semibold text-foreground backdrop-blur transition-colors hover:bg-muted/40"
                    >
                      {collapsed ? (
                        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      ) : (
                        <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      )}
                      <span className="truncate">{label}</span>
                      <span className="ml-auto shrink-0 text-xs font-normal tabular-nums text-muted-foreground">
                        {rows.length}
                      </span>
                    </button>
                  ) : null}
                  {!collapsed ? rows.map((item) => {
                    const selected = item === current;
                    const sender = resolveRowSender(item, agentMap, agentByName);
                    return (
                      <button
                        type="button"
                        key={item.id}
                        data-decision-row={item.id}
                        ref={selected ? row : undefined}
                        aria-current={selected ? "true" : undefined}
                        className={cn(
                          "relative flex w-full flex-col gap-1.5 border-b border-border/50 px-4 py-3.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-current:bg-selected",
                          selected && "before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-primary",
                          ANALYTICS_WORK_CONTENT_CLASS,
                        )}
                        onClick={() => select(item.id)}
                      >
                        <span className="flex w-full items-center gap-2 text-xs">
                          {sender.agent ? (
                            <AgentAvatar agent={sender.agent} name={sender.label} size={20} />
                          ) : null}
                          <span className={cn("truncate font-medium", selected ? "text-foreground" : "text-muted-foreground")}>
                            {sender.label}
                          </span>
                          <time
                            dateTime={item.activityAt}
                            className="ml-auto shrink-0 tabular-nums text-muted-foreground"
                          >
                            {timeAgo(item.activityAt)}
                          </time>
                        </span>
                        <span className={cn("line-clamp-2 text-sm font-medium leading-snug", selected ? "text-foreground" : "text-foreground/90")}>
                          {coordinatorCardTitle(item)}
                        </span>
                      </button>
                    );
                  }) : null}
                </div>
              );
            })}
            {more ? <div className="p-3">{more}</div> : null}
          </nav>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize decision list"
            aria-valuemin={MIN_LIST_WIDTH}
            aria-valuemax={MAX_LIST_WIDTH}
            aria-valuenow={effectiveListWidth}
            tabIndex={0}
            data-decision-columns-resizer=""
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerUp}
            onPointerCancel={handleResizePointerUp}
            onDoubleClick={() => updateWidth(DEFAULT_LIST_WIDTH, true)}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft") {
                event.preventDefault();
                updateWidth(effectiveListWidth - 16, true);
              } else if (event.key === "ArrowRight") {
                event.preventDefault();
                updateWidth(effectiveListWidth + 16, true);
              } else if (event.key === "Home") {
                event.preventDefault();
                updateWidth(DEFAULT_LIST_WIDTH, true);
              }
            }}
            className={cn(
              "group absolute inset-y-0 right-0 z-20 hidden w-2 translate-x-1/2 cursor-col-resize items-stretch justify-center outline-none @3xl:flex",
              "focus-visible:ring-2 focus-visible:ring-ring",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "h-full w-px bg-border transition-colors group-hover:w-0.5 group-hover:bg-primary/60",
                resizing && "w-0.5 bg-primary",
              )}
            />
          </div>
        </div>
        <div
          className={cn(
            "flex h-full min-h-0 min-w-0 flex-col bg-background @3xl:flex",
            index < 0 && "hidden",
          )}
        >
          <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-4 py-2 text-xs text-muted-foreground @3xl:hidden">
            <Button ref={back} size="sm" variant="ghost" onClick={() => select(null)}>
              <ChevronLeft className="size-4" />
              Inbox
            </Button>
            <span className="ml-auto tabular-nums">
              {currentIndex + 1} of {items.length}
            </span>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Previous decision"
              disabled={index <= 0}
              onClick={() => select(items[index - 1].id)}
            >
              <ChevronLeft className="size-4" />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Next decision"
              disabled={currentIndex === items.length - 1}
              onClick={() => select(items[currentIndex + 1].id)}
            >
              <ChevronRight className="size-4" />
            </Button>
          </div>
          <div
            ref={detail}
            className="min-h-0 flex-1 overflow-y-auto px-6 py-3"
          >
            <div className="mx-auto w-full max-w-3xl">
              {items.map((item) => {
                const active = item === current;
                if (!active && !edited.has(item.id) && !settlingIds.has(`${item.sourceKind}:${item.subject.id}`))
                  return null;
                return (
                  <div
                    key={item.id}
                    hidden={!active}
                    onChangeCapture={() => keepDraft(item.id)}
                    onClickCapture={event => {
                      if (event.target instanceof Element && event.target.closest("button, [role=radio], [role=checkbox], [role=option]")) {
                        keepDraft(item.id);
                      }
                    }}
                  >
                    {renderCard(item)}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
