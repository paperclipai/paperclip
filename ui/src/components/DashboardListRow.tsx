import type { ReactNode } from "react";
import { Link } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";
import { CellMarquee } from "./CellMarquee";

export function DashboardListRow({
  leading, children, metadata, identifier, timestamp, to, className,
}: {
  leading: ReactNode;
  children: ReactNode;
  metadata?: ReactNode;
  identifier?: string;
  timestamp: Date | string;
  to: string | null;
  className?: string;
}) {
  const title = (
    <CellMarquee cell="dashboard-title" interactWithParent tabbable={!to}>
      {children}
    </CellMarquee>
  );
  return (
    <div
      className={cn(
        "dashboard-list-row relative flex min-w-0 items-center gap-2 text-sm",
        to && "transition-colors hover:bg-muted",
        className,
      )}
    >
      <span className="flex size-6 shrink-0 items-center justify-center">{leading}</span>
      {to ? (
        <Link
          to={to}
          className="min-w-0 flex-1 text-inherit no-underline outline-none after:absolute after:inset-0 after:z-10 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
        >
          {identifier && <span className="sr-only">{identifier} </span>}
          {title}
        </Link>
      ) : <span className="min-w-0 flex-1">{title}</span>}
      {metadata}
      {identifier && (
        <span className="max-w-1/5 shrink-0 truncate text-right font-mono text-(length:--text-micro) text-muted-foreground" title={identifier}>
          {identifier}
        </span>
      )}
      <time className="min-w-14 shrink-0 whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground" dateTime={new Date(timestamp).toISOString()}>
        {timeAgo(timestamp)}
      </time>
    </div>
  );
}
