import { useMemo, useState, type ReactNode } from "react";
import { Link } from "@/lib/router";
import { MetricCard } from "@/components/MetricCard";
import { Panel, panelColumnHeaderClassName } from "@/components/Panel";
import { CheckCircle2, Clock3, DollarSign } from "lucide-react";
import { cn, formatCents } from "@/lib/utils";
import { timeAgo } from "@/lib/timeAgo";
import {
  OverviewFilterChips,
  OverviewFilterMenu,
  OverviewRangeControl,
  type OverviewFilterOption,
} from "./OverviewControls";
import {
  formatDuration,
  sortDoneRows,
  type DoneSort,
  type OverviewDoneTask,
  type OverviewFilter,
  type OverviewRange,
} from "./overview-data";

/** A done task with what its runs cost, once the cost summary has loaded. */
export interface OverviewDoneRow extends OverviewDoneTask {
  agentName: string | null;
  /** Null while the task's cost summary is loading or unavailable. */
  costCents: number | null;
  runCount: number | null;
}

/** One agent run that is going on now. */
export interface OverviewNowRun {
  runId: string;
  agentId: string;
  agentName: string;
  status: string;
  issueId: string | null;
  identifier: string | null;
  title: string;
  startedAt: string | null;
  createdAt: string;
  /** The run's latest status line or assistant output. */
  latest: string | null;
  /** Spend on the task so far; null while loading. */
  costCents: number | null;
}

export interface OverviewTile {
  value: string | number;
  label: string;
  lines: ReactNode[];
}

export interface OverviewViewProps {
  range: OverviewRange;
  onRangeChange: (range: OverviewRange) => void;
  filter: OverviewFilter;
  onFilterChange: (filter: OverviewFilter) => void;
  agents: OverviewFilterOption[];
  projects: OverviewFilterOption[];
  tiles: { done: OverviewTile; time: OverviewTile; cost: OverviewTile };
  /** The latest done tasks, newest first; the table sorts them. */
  rows: OverviewDoneRow[];
  /** Every done task in the range that matches the filter. */
  totalDone: number;
  filterActive: boolean;
  nowRuns: OverviewNowRun[];
}

const DONE_SORTS: ReadonlyArray<{ value: DoneSort; label: string; className: string }> = [
  { value: "recent", label: "Finished", className: "w-24" },
  { value: "time", label: "Time", className: "w-20" },
  { value: "cost", label: "Cost", className: "w-20" },
];

function taskHref(task: { identifier: string | null; id: string }) {
  return `/issues/${task.identifier ?? task.id}`;
}

function DonePanel({ rows, totalDone, filterActive }: { rows: OverviewDoneRow[]; totalDone: number; filterActive: boolean }) {
  const [sort, setSort] = useState<DoneSort>("recent");
  const costById = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of rows) if (row.costCents !== null) map.set(row.id, row.costCents);
    return map;
  }, [rows]);
  const sorted = useMemo(() => sortDoneRows(rows, sort, costById), [rows, sort, costById]);
  return (
    <Panel
      title="Done"
      right={totalDone > 0 ? <span className="text-sm tabular-nums text-muted-foreground">Latest {rows.length} of {totalDone}</span> : null}
    >
      <div className={cn(panelColumnHeaderClassName, "flex items-center")}>
        <span className="min-w-0 flex-1">Task</span>
        {DONE_SORTS.map((column) => (
          <button
            key={column.value}
            type="button"
            aria-pressed={sort === column.value}
            onClick={() => setSort(column.value)}
            className={cn("shrink-0 text-left uppercase hover:text-foreground aria-pressed:text-foreground", column.className)}
          >
            {column.label}{sort === column.value ? " ↓" : ""}
          </button>
        ))}
      </div>
      {sorted.length === 0 ? (
        <p className="px-4 py-4 text-sm text-muted-foreground">
          {filterActive ? "No finished tasks match the filter." : "Nothing finished in this range."}
        </p>
      ) : (
        <div className="divide-y divide-border">
          {sorted.map((row) => (
            <Link
              key={row.id}
              to={taskHref(row)}
              className="flex items-start px-4 py-2.5 text-inherit no-underline transition-colors hover:bg-accent"
            >
              <span className="flex min-w-0 flex-1 flex-col gap-0.5 pr-3">
                <span className="truncate text-sm font-medium text-foreground" title={row.title}>{row.title}</span>
                <span className="flex min-w-0 items-center gap-1.5 truncate text-sm text-muted-foreground">
                  {row.identifier && <span className="font-mono text-xs">{row.identifier}</span>}
                  {row.agentName && <span className="truncate">{row.agentName}</span>}
                  {row.runCount !== null && (
                    <span className="shrink-0 tabular-nums">{row.runCount === 1 ? "1 run" : `${row.runCount} runs`}</span>
                  )}
                </span>
              </span>
              <span className="w-24 shrink-0 text-sm text-muted-foreground">
                <time dateTime={row.completedAt.toISOString()}>{timeAgo(row.completedAt)}</time>
              </span>
              <span className="w-20 shrink-0 text-sm tabular-nums text-foreground">{formatDuration(row.durationMs)}</span>
              <span className="w-20 shrink-0 text-sm tabular-nums text-foreground">
                {row.costCents === null ? <span className="text-(--rf-ink-3)">–</span> : formatCents(row.costCents)}
              </span>
            </Link>
          ))}
        </div>
      )}
    </Panel>
  );
}

function NowPanel({ runs }: { runs: OverviewNowRun[] }) {
  const running = runs.filter((run) => run.status === "running").length;
  const queued = runs.length - running;
  return (
    <Panel
      title="Now"
      right={
        <span className="text-sm tabular-nums text-muted-foreground">
          {running} running{queued > 0 ? ` · ${queued} queued` : ""}
        </span>
      }
    >
      {runs.length === 0 ? (
        <p className="border-t border-border px-4 py-4 text-sm text-muted-foreground">Nothing running right now.</p>
      ) : (
        <div className="divide-y divide-border border-t border-border">
          {runs.map((run) => {
            const isRunning = run.status === "running";
            const since = isRunning && run.startedAt ? `started ${timeAgo(run.startedAt)}` : `queued ${timeAgo(run.createdAt)}`;
            return (
              <Link
                key={run.runId}
                to={run.issueId ? taskHref({ identifier: run.identifier, id: run.issueId }) : `/agents/${run.agentId}/runs/${run.runId}`}
                className="flex flex-col gap-0.5 px-4 py-3 text-inherit no-underline transition-colors hover:bg-accent"
              >
                <span className="flex items-center justify-between gap-3">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium text-foreground" title={run.title}>{run.title}</span>
                    {isRunning ? (
                      <span className="size-1.5 shrink-0 rounded-full bg-(--rf-live)" aria-label="Running" role="img" />
                    ) : (
                      <span className="shrink-0 rounded-full bg-(--rf-raised) px-2 py-0.5 text-xs font-medium text-muted-foreground">Queued</span>
                    )}
                  </span>
                  <span className="shrink-0 text-sm tabular-nums text-muted-foreground">
                    {since}
                    {run.costCents !== null && run.costCents > 0 ? ` · ${formatCents(run.costCents)} so far` : ""}
                  </span>
                </span>
                <span className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground">
                  <span className="truncate">{run.agentName}</span>
                  {run.identifier && <span className="shrink-0 font-mono text-xs">{run.identifier}</span>}
                </span>
                {run.latest && <span className="truncate text-sm text-foreground">Latest: {run.latest}</span>}
              </Link>
            );
          })}
        </div>
      )}
    </Panel>
  );
}

const TILE_ICONS = { done: CheckCircle2, time: Clock3, cost: DollarSign } as const;

export function OverviewView({
  range,
  onRangeChange,
  filter,
  onFilterChange,
  agents,
  projects,
  tiles,
  rows,
  totalDone,
  filterActive,
  nowRuns,
}: OverviewViewProps) {
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <h1 className="text-3xl font-semibold tracking-tight text-foreground">Overview</h1>
          <p className="text-sm text-muted-foreground">What got done and what it took.</p>
        </div>
        <div className="flex items-center gap-2">
          <OverviewFilterMenu filter={filter} onChange={onFilterChange} agents={agents} projects={projects} />
          <OverviewRangeControl value={range} onChange={onRangeChange} />
        </div>
      </div>
      <OverviewFilterChips filter={filter} onChange={onFilterChange} agents={agents} projects={projects} />

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {(Object.keys(TILE_ICONS) as Array<keyof typeof TILE_ICONS>).map((key) => (
          <MetricCard
            key={key}
            icon={TILE_ICONS[key]}
            value={tiles[key].value}
            label={tiles[key].label}
            description={
              tiles[key].lines.length > 0 ? (
                <span className="flex flex-col gap-0.5">
                  {tiles[key].lines.map((line, index) => <span key={index}>{line}</span>)}
                </span>
              ) : undefined
            }
          />
        ))}
      </div>

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-5">
        <div className="min-w-0 lg:col-span-3">
          <DonePanel rows={rows} totalDone={totalDone} filterActive={filterActive} />
        </div>
        <div className="min-w-0 lg:col-span-2">
          <NowPanel runs={nowRuns} />
        </div>
      </div>
    </div>
  );
}
