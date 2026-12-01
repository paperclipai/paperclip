import { cn } from "@/lib/utils";

interface TaskChatSuggestedRepliesProps {
  suggestions: string[];
  onPick: (suggestion: string) => void;
  disabled?: boolean;
  className?: string;
}

/**
 * Prompts the agent offered at the end of its last reply, shown as quiet pills
 * right above the composer. Picking one sends it as the user's next message.
 */
export function TaskChatSuggestedReplies({ suggestions, onPick, disabled = false, className }: TaskChatSuggestedRepliesProps) {
  if (suggestions.length === 0) return null;
  return (
    <div
      role="group"
      aria-label="Suggested replies"
      data-testid="task-chat-suggested-replies"
      className={cn("flex flex-wrap gap-1.5 px-1", className)}
    >
      {suggestions.map((suggestion) => (
        <button
          key={suggestion}
          type="button"
          disabled={disabled}
          onClick={() => onPick(suggestion)}
          className={cn(
            "max-w-full truncate rounded-full bg-foreground/[0.05] px-3 py-1.5 text-left text-[13px] leading-5 text-muted-foreground",
            "transition-colors hover:bg-foreground/[0.09] hover:text-foreground",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
            "disabled:pointer-events-none disabled:opacity-50",
          )}
        >
          {suggestion}
        </button>
      ))}
    </div>
  );
}
