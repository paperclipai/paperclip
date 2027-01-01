import type { KeyboardEvent, ReactNode } from "react";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { TaskChatItem } from "../task-chat/task-chat-model";
import { useChatShareSelection } from "./selection";

function rowLabel(item: TaskChatItem): string {
  if (item.kind === "message") return `${item.isCurrentUser ? "You" : (item.authorName ?? "Message")}: ${item.text.slice(0, 120)}`;
  return "title" in item && typeof item.title === "string" ? item.title : "Item";
}

/**
 * A thread row. While messages are being picked it gains a check column, and
 * the row itself becomes the checkbox.
 *
 * The row keeps one structure at rest and while picking, so entering and
 * leaving selection never remounts the message: what a card holds in its own
 * state, such as the tasks picked on a suggestion, stays as it is. Without a
 * selection (Chat sharing off) it renders its children untouched.
 */
export function ChatShareRow({ item, children }: { item: TaskChatItem; children: ReactNode }) {
  const selection = useChatShareSelection();
  if (!selection) return <>{children}</>;
  const active = selection.stage !== "rest";
  const shareable = selection.isShareable(item.id);
  const checked = active && selection.isSelected(item.id);
  const interactive = active && shareable && selection.stage === "selecting";
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    selection.toggle(item.id, event.shiftKey);
  };
  return (
    <div
      role={interactive ? "checkbox" : undefined}
      aria-checked={interactive ? checked : undefined}
      aria-label={interactive ? rowLabel(item) : undefined}
      tabIndex={interactive ? 0 : undefined}
      data-chat-share-row={active ? (checked ? "on" : "off") : undefined}
      onClick={interactive ? (event) => selection.toggle(item.id, event.shiftKey) : undefined}
      onKeyDown={interactive ? onKeyDown : undefined}
      className={cn(
        active && "-mx-3 grid grid-cols-(--chat-share-row-cols) items-start rounded-xl px-3 py-2 outline-none transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring",
        interactive && "cursor-pointer select-none",
        interactive && !checked && "hover:bg-(--selected)/45",
        checked && "bg-(--selected)",
      )}
    >
      {active ? (
        <span aria-hidden className="pt-1">
          <span
            className={cn(
              "flex size-5.5 items-center justify-center rounded-full border transition-colors motion-reduce:transition-none",
              checked ? "border-foreground bg-foreground text-background" : "border-(--chat-share-check-edge) bg-background text-transparent",
              (!shareable || (selection.stage === "share" && !checked)) && "invisible",
            )}
          >
            <Check className="size-3.5" strokeWidth={3} />
          </span>
        </span>
      ) : null}
      <div inert={active} className="min-w-0">
        {children}
      </div>
    </div>
  );
}

/** Cancel, the count and Select all, pinned to the top of the thread while picking. */
export function ChatShareSelectionHeader({ compact = false }: { compact?: boolean }) {
  const selection = useChatShareSelection();
  if (!selection || selection.stage === "rest") return null;
  const size = compact ? "default" : "sm";
  const all = selection.count === selection.rows.length && selection.count > 0;
  return (
    <div data-testid="chat-share-selection-header" className="sticky top-0 z-20 -mx-3 border-b border-border bg-background px-3 py-2">
      <div role="toolbar" aria-label="Selection" className="grid min-h-9 grid-cols-3 items-center">
        <span className="justify-self-start">
          <Button variant="ghost" size={size} onClick={selection.cancel}>
            Cancel
          </Button>
        </span>
        <span aria-live="polite" className="justify-self-center text-label font-label text-foreground">
          {selection.count === 0 ? "Select items" : `${selection.count} selected`}
        </span>
        <span className="justify-self-end">
          {selection.stage === "selecting" ? (
            <Button variant="ghost" size={size} onClick={all ? selection.clear : selection.selectAll}>
              {all ? "Select none" : "Select all"}
            </Button>
          ) : null}
        </span>
      </div>
    </div>
  );
}
