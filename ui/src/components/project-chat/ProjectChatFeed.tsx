import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ProjectChatTimelineEntry } from "@paperclipai/shared";
import { TaskChatLoadingShell } from "@/components/task-chat/TaskChatLoadingShell";
import { spacingKind, taskChatItemSpacingClass } from "@/components/task-chat/TaskChatThreadView";
import { TaskMessageScroller, type ScrollingHistory } from "@/components/task-chat/TaskMessageScroller";
import { TaskChatPresentationProvider } from "@/components/task-chat/presentation-mode";
import { taskChatScrollEntry, TaskChatScrollNavigation, TaskChatScrollReady } from "@/components/task-chat/scroll-navigation";
import { useOffscreenRows } from "@/components/task-chat/useOffscreenRows";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";
import { useLocation, useNavigationType } from "@/lib/router";
import { cn } from "@/lib/utils";
import {
  arrangeProjectChatNodes,
  createProjectChatFeedNode,
  orderProjectChatRows,
  useProjectChatFeedValue,
  type ProjectChatFeed as Feed,
  type ProjectChatFeedLanes,
  type ProjectChatFeedRow,
} from "./project-chat-feed";
import { ProjectChatEntry } from "./ProjectChatEntry";
import { useProjectChatTimeline } from "./project-chat-room";

const allLanes = (lanes: ProjectChatFeedLanes) => lanes;

function rowSpacing(row: ProjectChatFeedRow, previous: ProjectChatFeedRow | undefined) {
  if (!previous) return undefined;
  if (previous.item?.kind === "message") return "mt-1";
  if (!row.item || !previous.item || row.lane !== previous.lane) return "mt-6";
  return taskChatItemSpacingClass(spacingKind(row.item), previous.item);
}

function FeedRows({ feed, rows, tails }: { feed: Feed; rows: readonly ProjectChatFeedRow[]; tails: readonly HTMLDivElement[] }) {
  const rowsRef = useRef<HTMLDivElement | null>(null);
  const tailsRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    feed.host = rowsRef.current;
    return () => { feed.host = null; };
  }, [feed]);
  useLayoutEffect(() => {
    rows.forEach((row, index) => {
      const className = cn(rowSpacing(row, rows[index - 1]), row.className);
      if (row.node.className !== className) row.node.className = className;
    });
    arrangeProjectChatNodes(rowsRef.current!, rows.map((row) => row.node));
  }, [rows]);
  useLayoutEffect(() => arrangeProjectChatNodes(tailsRef.current!, tails), [tails]);
  useOffscreenRows(rowsRef, rows);
  return (
    <>
      <div ref={rowsRef} className="flex flex-col" data-testid="project-chat-rows" />
      <div ref={tailsRef} className="flex flex-col *:mt-6 *:empty:hidden" data-testid="project-chat-live" />
    </>
  );
}

export function ProjectChatFeed({ feed, revealed, mobile, coordinator, focusBlocked, shellRef, notice, children }: {
  feed: Feed;
  revealed: boolean;
  mobile: boolean;
  coordinator: boolean;
  focusBlocked: boolean;
  shellRef: (node: HTMLElement | null) => void;
  notice?: ReactNode;
  children?: ReactNode;
}) {
  const timeline = useProjectChatTimeline();
  const lanes = useProjectChatFeedValue(feed, allLanes);
  const location = useLocation();
  const navigationType = useNavigationType();
  const entryNodes = useRef(new Map<string, HTMLDivElement>());
  const entries = timeline?.entries;
  const timelineStart = timeline?.windowStart ?? -Infinity;

  const { rows, simple } = useMemo(() => {
    const ready = [...lanes.values()].filter((lane) => lane.ready);
    const laneStarts = new Map(ready.flatMap((lane) => (lane.issueId ? [[lane.issueId, lane.windowStart] as const] : [])));
    const others: { entry: ProjectChatTimelineEntry; row: ProjectChatFeedRow }[] = [];
    for (const entry of entries ?? []) {
      const ms = Date.parse(entry.createdAt);
      const laneStart = entry.laneId === null ? undefined : laneStarts.get(entry.laneId);
      if (laneStart !== undefined && ms >= laneStart) continue;
      let node = entryNodes.current.get(entry.id);
      if (!node) {
        node = createProjectChatFeedNode(null, entry.id);
        entryNodes.current.set(entry.id, node);
      }
      others.push({ entry, row: { key: entry.id, ms, item: null, lane: entry.laneId, node, className: ANALYTICS_MASK_CLASS } });
    }
    return {
      simple: others,
      rows: orderProjectChatRows([
        ...ready.flatMap((lane) => lane.rows.filter((row) => row.ms >= lane.windowStart)),
        ...others.map(({ row }) => row),
      ], timelineStart),
    };
  }, [lanes, entries, timelineStart]);
  useLayoutEffect(() => {
    const kept = new Set(simple.map(({ entry }) => entry.id));
    for (const id of entryNodes.current.keys()) if (!kept.has(id)) entryNodes.current.delete(id);
  }, [simple]);
  const tails = useMemo(() => [...lanes.values()].flatMap((lane) => (lane.ready && lane.tail ? [lane.tail] : [])), [lanes]);

  const olderLanes = [...lanes.values()].filter((lane) => lane.ready && lane.hasOlder);
  const history: ScrollingHistory = {
    hasMore: Boolean(timeline?.hasOlder) || olderLanes.length > 0,
    loading: Boolean(timeline?.loadingOlder) || [...lanes.values()].some((lane) => lane.ready && lane.loadingOlder),
    error: timeline?.olderError || olderLanes.some((lane) => lane.olderError),
    load: () => Promise.all([
      timeline?.hasOlder ? timeline.loadOlder() : undefined,
      ...olderLanes.filter((lane) => lane.windowStart >= timelineStart).map((lane) => lane.loadOlder()),
    ]),
  };
  const empty = revealed && rows.length === 0 && !history.hasMore && !notice && !tails.some((tail) => tail.childElementCount > 0);

  return (
    <TaskChatScrollNavigation.Provider value={{ ...taskChatScrollEntry(location), restore: navigationType === "POP" }}>
      <TaskChatScrollReady.Provider value={revealed}>
        <TaskChatPresentationProvider mode="streamlined">
          <div ref={shellRef} className="relative flex min-h-0 flex-1 flex-col" data-testid="task-chat-thread">
            {revealed ? null : (
              <div className={cn("absolute inset-0 z-30 overflow-hidden bg-background", ANALYTICS_MASK_CLASS)} data-testid="task-chat-history-loading">
                <TaskChatLoadingShell mobile={mobile} streamlined coordinator={coordinator} />
              </div>
            )}
            <div className={cn("flex min-h-0 flex-1 flex-col", !revealed && "invisible")} inert={!revealed} aria-busy={!revealed}>
              <TaskMessageScroller contentKey={rows} scrollingHistory={history} transcriptKind="agent" entryFocusBlocked={focusBlocked}>
                <div className={cn(
                  "paperclip-mobile-thread mx-auto flex w-full max-w-(--tc-shell-max-w) flex-col px-1 py-3 md:px-0 md:pb-4",
                  !mobile && "pt-3",
                )}>
                  <div data-project-chat-header="" className="empty:hidden" />
                  {empty ? (
                    <p className="px-3 py-10 text-center text-sm text-muted-foreground">
                      Everyone in this project can read this chat. Pick who each message goes to.
                    </p>
                  ) : null}
                  <FeedRows feed={feed} rows={rows} tails={tails} />
                  {notice ? <div className="mt-6 flex flex-col items-start gap-3">{notice}</div> : null}
                </div>
              </TaskMessageScroller>
            </div>
            {children}
          </div>
          {simple.map(({ entry, row }) => createPortal(<ProjectChatEntry entry={entry} />, row.node, entry.id))}
        </TaskChatPresentationProvider>
      </TaskChatScrollReady.Provider>
    </TaskChatScrollNavigation.Provider>
  );
}
