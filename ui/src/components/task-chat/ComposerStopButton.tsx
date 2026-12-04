import { Loader2, Square } from "lucide-react";
import { cn } from "@/lib/utils";

interface ComposerStopButtonProps {
  stopping: boolean;
  disabled?: boolean;
  onStop: () => void;
  variant?: "primary" | "secondary";
  className?: string;
  testId?: string;
}

export function ComposerStopButton({
  stopping,
  disabled = false,
  onStop,
  variant = "secondary",
  className,
  testId,
}: ComposerStopButtonProps) {
  return (
    <button
      type="button"
      onClick={onStop}
      disabled={disabled || stopping}
      title={stopping ? "Stopping…" : "Stop response"}
      aria-label={stopping ? "Stopping…" : "Stop"}
      className={cn(
        "flex size-8 min-h-8 min-w-8 shrink-0 aspect-square items-center justify-center rounded-full transition-transform hover:scale-105 disabled:scale-100 disabled:opacity-50",
        variant === "secondary"
          ? "border border-border bg-secondary text-secondary-foreground hover:bg-accent"
          : "bg-foreground text-background",
        className,
      )}
      data-testid={testId}
      data-slot="icon-button"
    >
      {stopping ? (
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
      ) : (
        <Square className="h-3.5 w-3.5 fill-current" aria-hidden />
      )}
    </button>
  );
}
