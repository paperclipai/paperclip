import { uiStyle } from "@/lib/ui-refresh";
import { ShieldAlert } from "lucide-react";
import { cn } from "@/lib/utils";

export function UnverifiedServerBadge({ host, className }: { host: string | null; className?: string }) {
  return (
    <div className={cn("flex flex-wrap items-center gap-2 text-xs", className)}>
      <span className={`inline-flex items-center gap-1 rounded-full border ${uiStyle("border-amber-500/40 bg-amber-500/10 px-2 py-0.5 font-medium text-amber-700 dark:text-amber-400", "border-warning/30 bg-warning-surface px-2 py-0.5 font-medium text-warning")}`}>
        <ShieldAlert className="h-3 w-3" />
        Unverified server
      </span>
      {host ? <span className="font-mono text-muted-foreground">{host}</span> : null}
    </div>
  );
}
