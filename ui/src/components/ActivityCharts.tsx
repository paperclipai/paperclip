import type { DashboardRunActivityDay, HeartbeatRun } from "@paperclipai/shared";
import { Card } from "@/components/ui/card";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Link } from "@/lib/router";
import { successRate } from "@/lib/activity-summary";

/* ---- Utilities ---- */

export function getLast14Days(): string[] {
  return Array.from({ length: 14 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (13 - i));
    return d.toISOString().slice(0, 10);
  });
}

function formatDayLabel(dateStr: string, withWeekday = false): string {
  return new Date(dateStr + "T12:00:00").toLocaleDateString(undefined, {
    weekday: withWeekday ? "short" : undefined,
    day: "numeric",
    month: "short",
  });
}

function emptyRunDay(date: string): DashboardRunActivityDay {
  return { date, succeeded: 0, failed: 0, recovered: 0, other: 0, total: 0, failedByErrorCode: {}, pending: 0 };
}

const runSegmentColors = {
  succeeded: "var(--status-task-icon-done)",
  recovered: "var(--status-task-todo)",
  failed: "var(--status-task-icon-blocked)",
  other: "var(--hex-737373)",
} as const;

/* ---- Sub-components ---- */

type Segment = { key: string; label: string; color: string; value: number };

type Day = {
  date: string;
  figure?: string | number;
  heightPct: number;
  segments: Segment[];
  summary: string;
  notes?: { label: string; value: number }[];
  href?: string;
};

function DayDetail({ day }: { day: Day }) {
  const rows = day.segments.filter((segment) => segment.value > 0 && segment.key !== "rate");
  return (
    <div className="space-y-1.5">
      <div>
        <p className="font-medium">{formatDayLabel(day.date, true)}</p>
        <p className="text-muted-foreground">{day.summary}</p>
      </div>
      {rows.length > 0 ? (
        <ul className="space-y-0.5">
          {rows.map((row) => (
            <li key={row.key} className="flex items-center gap-2">
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: row.color }} />
              <span className="text-muted-foreground">{row.label}</span>
              <span className="ml-auto pl-4 font-medium tabular-nums">{row.value}</span>
            </li>
          ))}
          {day.notes?.map((note) => (
            <li key={note.label} className="flex items-center gap-2 pl-4 text-muted-foreground">
              <span>{note.label}</span>
              <span className="ml-auto pl-4 tabular-nums">{note.value}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function DayColumn({ day }: { day: Day }) {
  const plotted = day.figure !== undefined;
  const label = `${day.date}: ${day.summary}`;
  const column = plotted ? (
    <div className="relative h-full w-full max-w-4">
      <span
        className="absolute left-1/2 -translate-x-1/2 pb-1 text-(length:--text-nano) text-muted-foreground tabular-nums group-hover:text-foreground"
        style={{ bottom: `${day.heightPct}%` }}
      >
        {day.figure}
      </span>
      <div
        className="absolute inset-x-0 bottom-0 flex flex-col-reverse gap-0.5 overflow-hidden rounded-t"
        style={{ height: `${day.heightPct}%`, minHeight: 2 }}
      >
        {day.segments.map((segment) =>
          segment.value > 0 ? (
            <div key={segment.key} style={{ flex: segment.value, backgroundColor: segment.color }} />
          ) : null,
        )}
      </div>
    </div>
  ) : null;
  const className = "group flex h-full min-w-0 flex-1 justify-center rounded-sm transition-colors hover:bg-muted/50";

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {day.href && plotted ? (
          <Link to={day.href} className={className} aria-label={label}>{column}</Link>
        ) : (
          <div className={className} aria-label={label}>{column}</div>
        )}
      </TooltipTrigger>
      <TooltipContent
        sideOffset={6}
        className="min-w-36 border border-border bg-popover text-left text-popover-foreground shadow-md [&>span:has(svg)]:hidden"
      >
        <DayDetail day={day} />
      </TooltipContent>
    </Tooltip>
  );
}

function ChartLegend({ items }: { items: { color: string; label: string }[] }) {
  return (
    <div className="flex min-h-4 flex-wrap items-center gap-x-3 gap-y-1">
      {items.map(item => (
        <span key={item.label} className="flex items-center gap-1.5 text-(length:--text-nano) text-muted-foreground">
          <span className="h-2 w-2 rounded-full shrink-0" style={{ backgroundColor: item.color }} />
          {item.label}
        </span>
      ))}
    </div>
  );
}

function DayChart({ days, legend }: { days: Day[]; legend: { color: string; label: string }[] }) {
  return (
    <div className="space-y-2">
      <div>
        <div className="flex h-28 items-end gap-0.5 border-b border-border pt-5">
          {days.map((day) => <DayColumn key={day.date} day={day} />)}
        </div>
        <div className="mt-1.5 flex justify-between text-(length:--text-nano) text-muted-foreground tabular-nums">
          <span>{days.length > 0 ? formatDayLabel(days[0].date) : null}</span>
          <span>{days.length > 0 ? formatDayLabel(days[days.length - 1].date) : null}</span>
        </div>
      </div>
      <ChartLegend items={legend} />
    </div>
  );
}

function legendFor(days: Day[]) {
  const seen = new Map<string, { color: string; label: string }>();
  for (const day of days) {
    for (const segment of day.segments) {
      if (segment.value > 0) seen.set(segment.key, { color: segment.color, label: segment.label });
    }
  }
  return Array.from(seen.values());
}

export function ChartCard({
  title,
  subtitle,
  value,
  children,
}: {
  title: string;
  subtitle?: string;
  value?: string | number;
  children: React.ReactNode;
}) {
  return (
    <Card elevation="low" className="gap-3 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-medium text-foreground">{title}</h3>
          {subtitle && <p className="text-(length:--text-nano) text-muted-foreground">{subtitle}</p>}
        </div>
        {value !== undefined && <p className="text-2xl font-semibold leading-none tabular-nums text-foreground">{value}</p>}
      </div>
      {children}
    </Card>
  );
}

/* ---- Chart Components ---- */

type RunChartProps =
  | { activity?: DashboardRunActivityDay[] | null; runs?: never }
  | { runs?: HeartbeatRun[] | null; activity?: never };

function aggregateRuns(runs: readonly HeartbeatRun[] = []): DashboardRunActivityDay[] {
  const days = getLast14Days();
  const grouped = new Map<string, DashboardRunActivityDay>();
  for (const day of days) grouped.set(day, emptyRunDay(day));
  for (const run of runs) {
    const day = new Date(run.createdAt).toISOString().slice(0, 10);
    const entry = grouped.get(day);
    if (!entry) continue;
    if (run.status === "succeeded") {
      entry.succeeded++;
    } else if (run.status === "failed" || run.status === "timed_out") {
      // A flat run list has no retry-chain linkage, so recovery can't be derived
      // here (the company dashboard computes it server-side). Attribute the
      // failure to its error class so the breakdown still renders.
      entry.failed++;
      const code = run.errorCode && run.errorCode.length > 0 ? run.errorCode : "unknown";
      entry.failedByErrorCode[code] = (entry.failedByErrorCode[code] ?? 0) + 1;
    } else {
      entry.other++;
      if (run.status === "queued" || run.status === "scheduled_retry" || run.status === "running") {
        entry.pending = (entry.pending ?? 0) + 1;
      }
    }
    entry.total++;
  }
  return Array.from(grouped.values());
}

function resolveRunActivity(props: RunChartProps): DashboardRunActivityDay[] {
  if (Array.isArray(props.activity)) return props.activity;
  if (Array.isArray(props.runs)) return aggregateRuns(props.runs);
  return [];
}

export function RunActivityChart(props: RunChartProps & { dayHref?: (date: string) => string }) {
  const activity = resolveRunActivity(props);
  const dates = activity.length > 0 ? activity.map((day) => day.date) : getLast14Days();
  const grouped = new Map(activity.map((day) => [day.date, day]));
  const maxValue = Math.max(...activity.map(v => v.total), 1);

  if (!activity.some(v => v.total > 0)) return <p className="text-xs text-muted-foreground">No runs yet</p>;

  const days: Day[] = dates.map((date) => {
    const entry = grouped.get(date) ?? emptyRunDay(date);
    return {
      date,
      figure: entry.total > 0 ? entry.total : undefined,
      heightPct: (entry.total / maxValue) * 100,
      segments: [
        { key: "succeeded", label: "Succeeded", color: runSegmentColors.succeeded, value: entry.succeeded },
        { key: "recovered", label: "Recovered", color: runSegmentColors.recovered, value: entry.recovered },
        { key: "failed", label: "Failed", color: runSegmentColors.failed, value: entry.failed },
        { key: "other", label: "Other", color: runSegmentColors.other, value: entry.other },
      ],
      summary: `${entry.total} run${entry.total === 1 ? "" : "s"}`,
      notes: Object.entries(entry.failedByErrorCode ?? {})
        .sort((a, b) => b[1] - a[1])
        .map(([label, value]) => ({ label, value })),
      href: props.dayHref?.(date),
    };
  });

  return <DayChart days={days} legend={legendFor(days)} />;
}

const priorityColors: Record<string, string> = {
  critical: "var(--status-task-icon-blocked)",
  high: "var(--hex-f97316)",
  medium: "var(--hex-eab308)",
  low: "var(--hex-6b7280)",
};

const priorityOrder = ["critical", "high", "medium", "low"] as const;

export function PriorityChart({ issues }: { issues: { priority: string; createdAt: Date }[] }) {
  const dates = getLast14Days();
  const grouped = new Map<string, Record<string, number>>();
  for (const date of dates) grouped.set(date, { critical: 0, high: 0, medium: 0, low: 0 });
  for (const issue of issues) {
    const date = new Date(issue.createdAt).toISOString().slice(0, 10);
    const entry = grouped.get(date);
    if (!entry) continue;
    if (issue.priority in entry) entry[issue.priority]++;
  }

  const totals = dates.map((date) => Object.values(grouped.get(date)!).reduce((a, b) => a + b, 0));
  const maxValue = Math.max(...totals, 1);
  if (!totals.some((total) => total > 0)) return <p className="text-xs text-muted-foreground">No tasks</p>;

  const days: Day[] = dates.map((date, index) => ({
    date,
    figure: totals[index] > 0 ? totals[index] : undefined,
    heightPct: (totals[index] / maxValue) * 100,
    segments: priorityOrder.map((priority) => ({
      key: priority,
      label: priority.charAt(0).toUpperCase() + priority.slice(1),
      color: priorityColors[priority],
      value: grouped.get(date)![priority],
    })),
    summary: `${totals[index]} task${totals[index] === 1 ? "" : "s"} created`,
  }));

  return <DayChart days={days} legend={legendFor(days)} />;
}

// DECISION-SHEET.md B5: chart status colors re-pointed at the canonical
// --status-task-* system (DESIGN.md principle 5 — an operator learns one
// status vocabulary; badge, row, chart, and log agree). Previously an
// independent palette (todo blue, in_progress violet, etc.). `backlog`
// deliberately keeps --project-none (pre-B5, per user ruling); the
// non-red priority series and warning success-rate tints retain their own hues.
// Progress, done, and blocked use the icon hues so bars and legends match
// the task icons in each theme.
const statusColors: Record<string, string> = {
  todo: "var(--status-task-todo)",
  in_progress: "var(--status-task-icon-in_progress)",
  in_review: "var(--status-task-in_review)",
  done: "var(--status-task-icon-done)",
  blocked: "var(--status-task-icon-blocked)",
  cancelled: "var(--status-task-cancelled)",
  backlog: "var(--project-none)",
};

const statusLabels: Record<string, string> = {
  todo: "To Do",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
  blocked: "Blocked",
  cancelled: "Cancelled",
  backlog: "Backlog",
};

export function IssueStatusChart({ issues }: { issues: { status: string; createdAt: Date }[] }) {
  const dates = getLast14Days();
  const grouped = new Map<string, Record<string, number>>();
  for (const date of dates) grouped.set(date, {});
  for (const issue of issues) {
    const date = new Date(issue.createdAt).toISOString().slice(0, 10);
    const entry = grouped.get(date);
    if (!entry) continue;
    entry[issue.status] = (entry[issue.status] ?? 0) + 1;
  }

  const totals = dates.map((date) => Object.values(grouped.get(date)!).reduce((a, b) => a + b, 0));
  const maxValue = Math.max(...totals, 1);
  if (!totals.some((total) => total > 0)) return <p className="text-xs text-muted-foreground">No tasks</p>;

  const days: Day[] = dates.map((date, index) => ({
    date,
    figure: totals[index] > 0 ? totals[index] : undefined,
    heightPct: (totals[index] / maxValue) * 100,
    segments: ["todo", "in_progress", "in_review", "done", "blocked", "cancelled", "backlog"].map((status) => ({
      key: status,
      label: statusLabels[status] ?? status,
      color: statusColors[status] ?? "var(--hex-6b7280)",
      value: grouped.get(date)![status] ?? 0,
    })),
    summary: `${totals[index]} task${totals[index] === 1 ? "" : "s"} created`,
  }));

  return <DayChart days={days} legend={legendFor(days)} />;
}

export function SuccessRateChart(props: RunChartProps & { dayHref?: (date: string) => string }) {
  const activity = resolveRunActivity(props);
  const dates = activity.length > 0 ? activity.map((day) => day.date) : getLast14Days();
  const grouped = new Map(activity.map((day) => [day.date, day]));

  if (!activity.some(v => v.total > 0)) return <p className="text-xs text-muted-foreground">No runs yet</p>;

  const days: Day[] = dates.map((date) => {
    const entry = grouped.get(date) ?? emptyRunDay(date);
    const succeeded = entry.succeeded + entry.recovered;
    const finished = entry.total - (entry.pending ?? 0);
    const rate = successRate([entry]);
    const color = rate === null ? "" : rate >= 80 ? "var(--status-task-icon-done)" : rate >= 50 ? "var(--hex-eab308)" : "var(--status-task-icon-blocked)";
    return {
      date,
      figure: rate === null ? undefined : `${rate}%`,
      heightPct: rate ?? 0,
      segments: [{ key: "rate", label: "Succeeded", color, value: rate === null ? 0 : 1 }],
      summary: finished > 0 ? `${succeeded} of ${finished} finished runs succeeded` : "No finished runs",
      href: props.dayHref?.(date),
    };
  });

  return (
    <DayChart
      days={days}
      legend={[
        { color: "var(--status-task-icon-done)", label: "80% or more" },
        { color: "var(--hex-eab308)", label: "50–79%" },
        { color: "var(--status-task-icon-blocked)", label: "Under 50%" },
      ]}
    />
  );
}
