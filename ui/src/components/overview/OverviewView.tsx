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
}: OverviewViewProps) {
  return (
    <section className="flex flex-col gap-5" aria-labelledby="overview-done-heading">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <h2 id="overview-done-heading" className="text-xl font-semibold tracking-tight text-foreground">What got done</h2>
          <p className="text-sm text-muted-foreground">Finished tasks, how long they took and what they cost.</p>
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

      <DonePanel rows={rows} totalDone={totalDone} filterActive={filterActive} />
    </section>
  );
}
