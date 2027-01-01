import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!timer) {
    now = Date.now();
    timer = setInterval(() => { now = Date.now(); listeners.forEach(notify => notify()); }, 30_000);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer) { clearInterval(timer); timer = undefined; }
  };
}
export function coordinatorRelativeLabel(value: string | Date, clock: number, compact = false) {
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) return null;
  const elapsed = Math.max(0, clock - timestamp);
  if (elapsed < 60_000) return compact ? "now" : "Just now";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m${compact ? "" : " ago"}`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h${compact ? "" : " ago"}`;
  if (elapsed < 604_800_000) return `${Math.floor(elapsed / 86_400_000)}d${compact ? "" : " ago"}`;
  return new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric", ...(new Date(value).getFullYear() !== new Date(clock).getFullYear() ? { year: "numeric" as const } : {}) });
}
let exactFormat: Intl.DateTimeFormat | undefined;
export function CoordinatorRelativeTime({
  value,
  className,
  compact = false,
  focusable = true,
}: {
  value: string | Date;
  className?: string;
  compact?: boolean;
  focusable?: boolean;
}) {
  const readLabel = () => coordinatorRelativeLabel(value, now, compact);
  const label = useSyncExternalStore(subscribe, readLabel, readLabel);
  if (!label) return null;
  const date = new Date(value);
  exactFormat ??= new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "long" });
  const exact = exactFormat.format(date);
  return <time dateTime={date.toISOString()} title={exact} aria-label={exact} tabIndex={focusable ? 0 : undefined} className={className}>{label}</time>;
}
