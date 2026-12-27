import { Share } from "lucide-react";
import { useChatShareSelection } from "./selection";

/** The share icon that leads a message's copy button. Renders nothing with Chat sharing off. */
export function ChatShareMessageButton({ itemId }: { itemId: string }) {
  const selection = useChatShareSelection();
  if (!selection || !selection.rows.some((row) => row.id === itemId)) return null;
  return (
    <button
      type="button"
      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      title="Share message"
      aria-label="Share message"
      onClick={() => selection.begin(itemId)}
    >
      <Share className="h-3.5 w-3.5" />
    </button>
  );
}
