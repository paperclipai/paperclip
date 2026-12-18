import { X } from "lucide-react";
import { Button } from "@/components/ui/button";

export function TouchReplySuggestion({ text, onFill, onDismiss }: {
  text: string;
  onFill: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="flex min-w-0 max-w-full items-center gap-1 overflow-x-auto overscroll-x-contain touch-pan-x"
      aria-label="Reply suggestions" data-testid="touch-reply-suggestions">
      <Button type="button" variant="outline" className="h-11 shrink-0 whitespace-nowrap font-normal"
        onClick={onFill}>
        {text}
      </Button>
      <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0"
        aria-label="Dismiss this reply suggestion" onClick={onDismiss}>
        <X aria-hidden />
      </Button>
    </div>
  );
}
