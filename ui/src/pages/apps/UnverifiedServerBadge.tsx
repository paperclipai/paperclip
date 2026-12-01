import { ShieldAlert } from "lucide-react";
import { cn } from "@/lib/utils";

export function UnverifiedServerBadge({ host, className }: { host: string | null; className?: string }) {
  return (
    <div className={cn("flex flex-wrap items-center gap-2 text-xs", className)}>
      <span className="inline-flex items-center gap-1 rounded-full border border-(--rf-held)/40 bg-(--rf-held-bg) px-2 py-0.5 font-medium text-(--rf-held)">
        <ShieldAlert className="h-3 w-3" />
        Unverified server
      </span>
      {host ? <span className="font-mono text-muted-foreground">{host}</span> : null}
    </div>
  );
}
