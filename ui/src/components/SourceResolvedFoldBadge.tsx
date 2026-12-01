import { Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";

export interface SourceResolvedFoldBadgeProps {
  className?: string;
  title?: string;
  /** When true (default) the leading sparkles icon is rendered. */
  showIcon?: boolean;
}

export function SourceResolvedFoldBadge({
  className,
  title = "System folded this run as a source-resolved false positive.",
  showIcon = true,
}: SourceResolvedFoldBadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-(length:--text-micro) font-medium",
        "border-(--rf-done)/60 bg-(--rf-done-bg) text-(--rf-done)",
        "dark:border-(--rf-done)/30 dark:bg-(--rf-done-bg) dark:text-(--rf-done)",
        className,
      )}
      title={title}
      aria-label="Source-resolved watchdog fold"
    >
      {showIcon ? <Sparkles className="h-3 w-3 text-(--rf-done)" aria-hidden /> : null}
      Source-resolved
    </span>
  );
}

export default SourceResolvedFoldBadge;
