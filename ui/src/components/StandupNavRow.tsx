import { Sunrise } from "lucide-react";
import { Link, useLocation } from "@/lib/router";
import { cn } from "@/lib/utils";

/** Pinned first row of the team list: the daily Standup feed. */
export function StandupNavRow() {
  const location = useLocation();
  const active = /(^|\/)standup\/?$/i.test(location.pathname);
  return <Link to="/standup" aria-current={active ? "page" : undefined}
    className={cn(
      "flex min-w-0 shrink-0 items-center gap-3 rounded-md px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
    )}>
    <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted">
      <Sunrise className="size-4 text-amber-500" />
    </span>
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate text-sm font-medium">Standup</span>
      <span className="truncate text-xs text-muted-foreground">Daily updates from every agent</span>
    </span>
  </Link>;
}
