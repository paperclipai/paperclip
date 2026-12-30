import { Mic } from "lucide-react";
import { cn } from "@/lib/utils";

interface ComposerDictationButtonProps {
  listening: boolean;
  disabled?: boolean;
  onToggle: () => void;
  testId?: string;
}

/** Microphone toggle that types speech into the composer. */
export function ComposerDictationButton({
  listening,
  disabled = false,
  onToggle,
  testId,
}: ComposerDictationButtonProps) {
  const label = listening ? "Stop dictation" : "Dictate";
  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={disabled}
      aria-pressed={listening}
      aria-label={label}
      title={listening ? "Stop dictation" : "Dictate (uses your browser's speech service)"}
      className={cn(
        "relative flex size-8 shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
        listening
          ? "bg-destructive/10 text-destructive hover:bg-destructive/15"
          : "text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
      data-testid={testId}
      data-state={listening ? "listening" : "idle"}
      data-slot="icon-button"
    >
      {listening ? (
        <span
          aria-hidden
          className="absolute inset-0 rounded-full ring-2 ring-destructive/40 motion-safe:animate-pulse"
        />
      ) : null}
      <Mic className="size-4" aria-hidden />
    </button>
  );
}
