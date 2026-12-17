/**
 * Work Timeline page (PAP-12424 / Phase C of PAP-12405).
 *
 * A Gantt-style view of company actor activity built on the Phase B endpoint
 * (`GET /companies/:companyId/timeline`). Rendering is the board-locked
 * Direction C (PAP-12422): dense rows, mini-map brush, custom inline SVG.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Bot, Clock3, Coins, GanttChartSquare, Minus, Plus, RotateCcw, type LucideIcon } from "lucide-react";
import type { WorkTimelineResult } from "@paperclipai/shared";
import { workTimelineApi, type WorkTimelineParams } from "@/api/workTimeline";
import { queryKeys } from "@/lib/queryKeys";
import { useCompany } from "@/context/CompanyContext";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { EmptyState } from "@/components/EmptyState";
import { PageSkeleton } from "@/components/PageSkeleton";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  WorkTimelineChart,
  clampZoomScale,
  defaultZoomForWindow,
  nearestZoomForScale,
  type VisibleTimelineWindow,
  type ZoomLevel,
  zoomScaleForLevel,
} from "@/components/timeline/WorkTimelineChart";
import { formatDuration, TIMELINE_COLORS } from "@/lib/timeline/layout";
import { cn } from "@/lib/utils";
import { useLocation } from "@/lib/router";
import { useStreamlinedUiEnabled } from "@/hooks/useStreamlinedUiEnabled";

type RangePreset = "today" | "7d" | "30d" | "custom";
const TIMELINE_INITIAL_PAGE_LIMIT = 200;

interface DateRangeState {
  fromDate: string;
  toDate: string;
}

interface TimelinePageParam {
  offset: number;
  from?: string;
  to?: string;
}

function timelineEventKey(event: WorkTimelineResult["events"][number]) {
  return `${event.actorId}\0${event.kind}\0${event.issueId}\0${event.at}`;
}

function timelineEdgeKey(edge: WorkTimelineResult["edges"][number]) {
  return `${edge.fromActorId}\0${edge.toActorId}\0${edge.issueId}\0${edge.at}\0${edge.kind}`;
}

export function mergeTimelinePages(pages: WorkTimelineResult[]): WorkTimelineResult | undefined {
  const firstPage = pages[0];
  if (!firstPage) return undefined;

  const actors = new Map<string, WorkTimelineResult["actors"][number]>();
  const spans = new Map<string, WorkTimelineResult["spans"][number]>();
  const events = new Map<string, WorkTimelineResult["events"][number]>();
  const edges = new Map<string, WorkTimelineResult["edges"][number]>();
  let totalIssues = 0;
  let capped = false;

  for (const page of pages) {
    totalIssues = Math.max(totalIssues, page.pagination.totalIssues);
    capped ||= page.window.capped;
    for (const actor of page.actors) actors.set(actor.id, actor);
    for (const span of page.spans) spans.set(span.runId, span);
    for (const event of page.events) events.set(timelineEventKey(event), event);
    for (const edge of page.edges) edges.set(timelineEdgeKey(edge), edge);
  }

  const lastPage = pages[pages.length - 1]!;
  return {
    actors: Array.from(actors.values()),
    spans: Array.from(spans.values()),
    events: Array.from(events.values()),
    edges: Array.from(edges.values()),
    pagination: {
      limit: lastPage.pagination.limit,
      offset: lastPage.pagination.offset,
      totalIssues,
      hasMore: lastPage.pagination.hasMore,
    },
    window: {
      ...firstPage.window,
      capped,
    },
  };
}

function dateInputValue(date: Date): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function presetRange(preset: Exclude<RangePreset, "custom">, now = new Date()): DateRangeState {
  const from = new Date(now);
  const to = new Date(now);
  if (preset === "today") {
    return { fromDate: dateInputValue(from), toDate: dateInputValue(to) };
  } else {
    from.setDate(from.getDate() - (preset === "7d" ? 6 : 29));
  }
  return { fromDate: dateInputValue(from), toDate: dateInputValue(to) };
}

function rangeWindow(range: DateRangeState): Pick<WorkTimelineParams, "from" | "to"> | null {
  if (!range.fromDate || !range.toDate) return null;
  const from = new Date(`${range.fromDate}T00:00:00`);
  const to = new Date(`${range.toDate}T23:59:59.999`);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) return null;
  return { from: from.toISOString(), to: to.toISOString() };
}

function rangeError(range: DateRangeState): string | null {
  if (!range.fromDate || !range.toDate) return "Choose a start and end date.";
  if (!rangeWindow(range)) return "Start date must be before end date.";
  return null;
}

function formatInteger(value: number): string {
  return new Intl.NumberFormat("en-US").format(value);
}

function formatCompactInteger(value: number): string {
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);
}

function spanStartMs(span: WorkTimelineResult["spans"][number]) {
  return new Date(span.start).getTime();
}

function spanEndMs(span: WorkTimelineResult["spans"][number], fallbackEndMs: number) {
  return span.end ? new Date(span.end).getTime() : fallbackEndMs;
}

function spanWindowOverlap(
  span: WorkTimelineResult["spans"][number],
  rawFallbackEndMs: number,
  windowFromMs: number,
  windowToMs: number,
) {
  const rawStartMs = spanStartMs(span);
  const rawEndMs = spanEndMs(span, rawFallbackEndMs);
  const startMs = Math.max(rawStartMs, windowFromMs);
  const endMs = Math.min(rawEndMs, windowToMs);
  return {
    clippedMs: Math.max(0, endMs - startMs),
    rawMs: Math.max(0, rawEndMs - rawStartMs),
  };
}

function spanWindowTokens(span: WorkTimelineResult["spans"][number], rawMs: number, clippedMs: number) {
  const totalTokens = span.usage?.totalTokens ?? 0;
  if (totalTokens <= 0 || clippedMs <= 0) return 0;
  if (rawMs <= 0 || clippedMs >= rawMs) return totalTokens;
  return Math.round(totalTokens * (clippedMs / rawMs));
}

function dataWindow(data: WorkTimelineResult): VisibleTimelineWindow {
  return {
    fromMs: new Date(data.window.from).getTime(),
    toMs: new Date(data.window.to).getTime(),
  };
}

export function timelineSummary(data: WorkTimelineResult, visibleWindow: VisibleTimelineWindow = dataWindow(data)) {
  const actorById = new Map(data.actors.map((actor) => [actor.id, actor]));
  const activeAgentIds = new Set<string>();
  const fullWindow = dataWindow(data);
  const windowFromMs = Math.max(fullWindow.fromMs, Math.min(fullWindow.toMs, visibleWindow.fromMs));
  const windowToMs = Math.max(windowFromMs, Math.min(fullWindow.toMs, visibleWindow.toMs));
  let activeMs = 0;
  let totalTokens = 0;
  let runs = 0;

  for (const span of data.spans) {
    const overlap = spanWindowOverlap(span, fullWindow.toMs, windowFromMs, windowToMs);
    if (overlap.clippedMs <= 0) continue;
    runs += 1;
    if (actorById.get(span.actorId)?.type === "agent") activeAgentIds.add(span.actorId);
    activeMs += overlap.clippedMs;
    totalTokens += spanWindowTokens(span, overlap.rawMs, overlap.clippedMs);
  }

  return {
    runs,
    agents: activeAgentIds.size,
    activeMs,
    totalTokens,
  };
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <div className="inline-flex overflow-hidden rounded-md border border-border">
      {options.map((opt, i) => (
        <button
          key={opt.value}
          type="button"
          onClick={() => onChange(opt.value)}
          aria-pressed={value === opt.value}
          className={cn(
            "px-3 py-1.5 text-xs transition-colors",
            i > 0 && "border-l border-border",
            value === opt.value
              ? "bg-primary text-primary-foreground"
              : "bg-card text-foreground hover:bg-muted",
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

/** Encoding key for the "Signal" timeline: colour = how each run started. */
function TimelineLegend() {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border px-3.5 py-2 text-xs text-muted-foreground">
      <span className="flex items-center gap-1.5">
        <span className="h-2.5 w-4 rounded-sm" style={{ backgroundColor: TIMELINE_COLORS.delegated }} />
        Delegated
      </span>
      <span className="flex items-center gap-1.5">
        <span className="h-2.5 w-4 rounded-sm" style={{ backgroundColor: TIMELINE_COLORS.automation }} />
        Automation
      </span>
      <span className="flex items-center gap-1.5">
        <span
          className="h-2.5 w-4 rounded-sm border border-dashed bg-transparent"
          style={{ borderColor: TIMELINE_COLORS.cancelled }}
        />
        Cancelled
      </span>
      <span className="flex items-center gap-1.5">
        <span className="h-3.5 w-0.5" style={{ backgroundColor: TIMELINE_COLORS.now }} />
        Now
      </span>
    </div>
  );
}

function TimelineSummaryStats({
  summary,
}: {
  summary: ReturnType<typeof timelineSummary>;
}) {
  const stats: { label: string; value: string; icon: LucideIcon }[] = [
    { label: "Runs", value: formatInteger(summary.runs), icon: GanttChartSquare },
    { label: "Agents", value: formatInteger(summary.agents), icon: Bot },
    { label: "Run time", value: formatDuration(0, summary.activeMs), icon: Clock3 },
    {
      label: "Tokens used",
      value: summary.totalTokens > 0 ? formatCompactInteger(summary.totalTokens) : "Not tracked",
      icon: Coins,
    },
  ];

  return (
    <dl className="grid flex-1 grid-cols-2 gap-3 border-y border-border py-3 md:grid-cols-4">
      {stats.map((stat) => {
        const Icon = stat.icon;
        return (
          <div key={stat.label} className="min-w-0">
            <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span>{stat.label}</span>
            </dt>
            <dd className="mt-1 truncate text-lg font-semibold tabular-nums text-foreground">{stat.value}</dd>
          </div>
        );
      })}
    </dl>
  );
}

function useTimelineRequestSignal(requestKey: string) {
  const controllersRef = useRef<Map<string, { key: string; controller: AbortController }>>(new Map());
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    for (const [entryKey, entry] of controllersRef.current.entries()) {
      if (entry.key !== requestKey) {
        entry.controller.abort();
        controllersRef.current.delete(entryKey);
      }
    }
    const capturedKey = requestKey;
    return () => {
      mountedRef.current = false;
      const capturedEntries = Array.from(controllersRef.current.entries()).filter(
        ([, entry]) => entry.key === capturedKey,
      );
      queueMicrotask(() => {
        if (!mountedRef.current) {
          for (const [entryKey, entry] of capturedEntries) {
            entry.controller.abort();
            if (controllersRef.current.get(entryKey) === entry) {
              controllersRef.current.delete(entryKey);
            }
          }
        }
      });
    };
  }, [requestKey]);

  return useCallback(
    (pageCursor: string) => {
      for (const [entryKey, entry] of controllersRef.current.entries()) {
        if (entry.key !== requestKey) {
          entry.controller.abort();
          controllersRef.current.delete(entryKey);
        }
      }
      const entryKey = `${requestKey}\0${pageCursor}`;
      const existing = controllersRef.current.get(entryKey);
      if (existing && !existing.controller.signal.aborted) {
        return existing.controller.signal;
      }
      const controller = new AbortController();
      controllersRef.current.set(entryKey, { key: requestKey, controller });
      return controller.signal;
    },
    [requestKey],
  );
}

export function Timeline({ embedded = false }: { embedded?: boolean } = {}) {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const location = useLocation();
  const { enabled: streamlinedUiEnabled, loaded: streamlinedUiLoaded } = useStreamlinedUiEnabled();
  const rawProjectId = useMemo(
    () => new URLSearchParams(location.search).get("projectId") || undefined,
    [location.search],
  );
  const scopedProjectId = useMemo(
    () => (rawProjectId && streamlinedUiEnabled ? rawProjectId : undefined),
    [rawProjectId, streamlinedUiEnabled],
  );
  const [zoom, setZoom] = useState<ZoomLevel>("day");
  const [zoomScale, setZoomScale] = useState<number | undefined>(undefined);
  const zoomTouched = useRef(false);
  const [rangePreset, setRangePreset] = useState<RangePreset>("7d");
  const [dateRange, setDateRange] = useState<DateRangeState>(() => presetRange("7d"));
  const [visibleWindow, setVisibleWindow] = useState<VisibleTimelineWindow | null>(null);

  useEffect(() => {
    if (!embedded) {
      setBreadcrumbs([{ label: scopedProjectId ? "Project Timeline" : "Timeline" }]);
    }
  }, [embedded, scopedProjectId, setBreadcrumbs]);

  const dateRangeError = rangeError(dateRange);
  const params: WorkTimelineParams | null = useMemo(() => {
    const window = rangeWindow(dateRange);
    if (!window) return null;
    return scopedProjectId ? { ...window, projectId: scopedProjectId } : window;
  }, [dateRange, scopedProjectId]);

  const timelineRequestKey = `${selectedCompanyId ?? ""}\0${dateRange.fromDate}\0${dateRange.toDate}\0${scopedProjectId ?? ""}`;
  const getRequestSignal = useTimelineRequestSignal(timelineRequestKey);

  const {
    data: timelinePages,
    isLoading,
    error,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
    fetchNextPage,
  } = useInfiniteQuery({
    queryKey: [
      ...queryKeys.workTimeline(selectedCompanyId ?? ""),
      dateRange.fromDate,
      dateRange.toDate,
      scopedProjectId ?? null,
    ],
    initialPageParam: { offset: 0 } as TimelinePageParam,
    queryFn: ({ pageParam }) =>
      workTimelineApi.get(
        selectedCompanyId!,
        {
          ...params!,
          ...(pageParam.from ? { from: pageParam.from } : {}),
          ...(pageParam.to ? { to: pageParam.to } : {}),
          limit: TIMELINE_INITIAL_PAGE_LIMIT,
          offset: pageParam.offset,
        },
        { signal: getRequestSignal(`${pageParam.offset}:${pageParam.from ?? ""}:${pageParam.to ?? ""}`) },
      ),
    getNextPageParam: (lastPage, allPages) => {
      if (!lastPage.pagination.hasMore) return undefined;
      const nextOffset = lastPage.pagination.offset + lastPage.pagination.limit;
      if (nextOffset <= lastPage.pagination.offset) return undefined;
      const pinnedWindow = allPages[0]?.window ?? lastPage.window;
      return {
        offset: nextOffset,
        from: pinnedWindow.from,
        to: pinnedWindow.to,
      };
    },
    enabled: !!selectedCompanyId && !!params && (!rawProjectId || streamlinedUiLoaded !== false),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const data = useMemo(
    () => (timelinePages ? mergeTimelinePages(timelinePages.pages) : undefined),
    [timelinePages],
  );

  useEffect(() => {
    if (!data || zoomTouched.current) return;
    const defaultZoom = defaultZoomForWindow(new Date(data.window.from).getTime(), new Date(data.window.to).getTime());
    setZoom(defaultZoom);
    setZoomScale(undefined);
  }, [data]);

  useEffect(() => {
    setVisibleWindow(null);
  }, [data?.window.from, data?.window.to]);

  const handleVisibleWindowChange = useCallback((nextWindow: VisibleTimelineWindow) => {
    setVisibleWindow((current) => (
      current?.fromMs === nextWindow.fromMs && current.toMs === nextWindow.toMs
        ? current
        : nextWindow
    ));
  }, []);

  if (!selectedCompanyId) {
    return (
      <>
        <EmptyState icon={GanttChartSquare} message="Select an organization to view its work timeline." />
      </>
    );
  }

  const header = (
    <div className="flex items-center gap-2">
      <GanttChartSquare className="h-6 w-6 text-muted-foreground" />
      <h1 className="text-3xl font-semibold tracking-tight">
        {scopedProjectId ? "Project Timeline" : "Work Timeline"}
      </h1>
    </div>
  );

  const adjustZoom = (factor: number) => {
    zoomTouched.current = true;
    const nextScale = clampZoomScale((zoomScale ?? zoomScaleForLevel(zoom)) * factor);
    setZoomScale(nextScale);
    setZoom(nearestZoomForScale(nextScale));
  };

  const resetZoom = () => {
    zoomTouched.current = true;
    if (data) {
      setZoom(defaultZoomForWindow(new Date(data.window.from).getTime(), new Date(data.window.to).getTime()));
    } else {
      setZoom("day");
    }
    setZoomScale(undefined);
  };

  const summary = data ? timelineSummary(data, visibleWindow ?? dataWindow(data)) : null;
  const loadedIssuesCount = data
    ? Math.min(data.pagination.totalIssues, data.pagination.offset + data.pagination.limit)
    : 0;

  const loadMoreButton = hasNextPage && data ? (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={isFetchingNextPage}
      onClick={() => void fetchNextPage()}
    >
      {isFetchingNextPage
        ? "Loading older..."
        : isFetchNextPageError
          ? `Retry loading older (${formatInteger(loadedIssuesCount)} of ${formatInteger(data.pagination.totalIssues)} tasks)`
          : `Load older (${formatInteger(loadedIssuesCount)} of ${formatInteger(data.pagination.totalIssues)} tasks)`}
    </Button>
  ) : null;

  const rangeControls = (
    <label data-canonical-toolbar="timeline-range" className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
      Range
      <Segmented
        value={rangePreset}
        onChange={(preset) => {
          if (preset === "custom") return;
          setRangePreset(preset);
          setDateRange(presetRange(preset));
        }}
        options={[
          { value: "today", label: "Today" },
          { value: "7d", label: "7 days" },
          { value: "30d", label: "30 days" },
        ]}
      />
      <Input
        type="date"
        value={dateRange.fromDate}
        onChange={(event) => {
          setRangePreset("custom");
          setDateRange((prev) => ({ ...prev, fromDate: event.target.value }));
        }}
        className="h-8 w-(--sz-150px) text-xs"
        aria-label="Timeline start date"
      />
      <span>to</span>
      <Input
        type="date"
        value={dateRange.toDate}
        onChange={(event) => {
          setRangePreset("custom");
          setDateRange((prev) => ({ ...prev, toDate: event.target.value }));
        }}
        className="h-8 w-(--sz-150px) text-xs"
        aria-label="Timeline end date"
      />
    </label>
  );

  const toolbar = (
    <div className="flex flex-wrap items-start gap-3">
      {summary && <TimelineSummaryStats summary={summary} />}
      <div data-canonical-toolbar="timeline-zoom" role="toolbar" className="ml-auto flex items-center gap-1 pt-3" aria-label="Timeline zoom controls">
        <Button
          type="button"
          variant="outline"
          size="icon-xs"
          onClick={() => adjustZoom(0.8)}
          aria-label="Zoom out"
          title="Zoom out"
        >
          <Minus className="h-3 w-3" />
        </Button>
        <Button
          type="button"
          variant="outline"
          size="icon-xs"
          onClick={() => adjustZoom(1.25)}
          aria-label="Zoom in"
          title="Zoom in"
        >
          <Plus className="h-3 w-3" />
        </Button>
        <Button
          type="button"
          variant="outline"
          size="icon-xs"
          onClick={resetZoom}
          aria-label="Reset zoom"
          title="Reset zoom"
        >
          <RotateCcw className="h-3 w-3" />
        </Button>
      </div>
    </div>
  );

  return (
    <div className="space-y-6">
      {header}
      {toolbar}

      {isLoading && <PageSkeleton />}

      {dateRangeError && (
        <div className="space-y-3">
          <EmptyState
            icon={GanttChartSquare}
            message={dateRangeError}
          />
          <div className="flex flex-wrap items-center justify-end gap-3">
            {rangeControls}
          </div>
        </div>
      )}

      {error && !data && (
        <EmptyState
          icon={GanttChartSquare}
          message="Couldn't load the timeline. The aggregation endpoint may be unavailable."
        />
      )}

      {data && !isLoading && !dateRangeError && (
        data.spans.length === 0 ? (
          <div className="space-y-3">
            <EmptyState
              icon={GanttChartSquare}
              message={scopedProjectId ? "No project activity in this window." : "No activity in this window."}
            />
            <div className="flex flex-wrap items-center justify-end gap-3">
              {loadMoreButton}
              {rangeControls}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <Card className="block py-0">
              <TimelineLegend />
              <WorkTimelineChart
                data={data}
                zoom={zoom}
                zoomScale={zoomScale}
                onVisibleWindowChange={handleVisibleWindowChange}
                onZoomScaleChange={(nextScale, nextZoom = nearestZoomForScale(nextScale)) => {
                  zoomTouched.current = true;
                  setZoomScale(nextScale);
                  setZoom(nextZoom);
                }}
              />
            </Card>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <p className="text-xs text-muted-foreground">
                  {data.spans.length} run{data.spans.length === 1 ? "" : "s"} ·{" "}
                  {new Date(data.window.from).toLocaleString()} to {new Date(data.window.to).toLocaleString()}
                  {data.window.capped ? " · window capped" : ""}
                </p>
                {loadMoreButton}
              </div>
              {rangeControls}
            </div>
          </div>
        )
      )}
    </div>
  );
}
