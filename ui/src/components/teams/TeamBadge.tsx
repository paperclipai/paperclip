import { Users } from "lucide-react";
import { cn } from "@/lib/utils";

export function TeamBadge({
  size = "sm",
  className,
}: {
  size?: "sm" | "md";
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground",
        size === "md" ? "size-8 [&>svg]:size-4" : "size-6 [&>svg]:size-3.5",
        className,
      )}
    >
      <Users />
    </span>
  );
}
