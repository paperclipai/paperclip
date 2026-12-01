import { Hourglass, Plug } from "lucide-react";
import { cn } from "@/lib/utils";

/** A runner's wait label, "Waiting for Connect OpenAI.": one short line. */
const WAIT_NOTICE_LINE = /^waiting for\b[^\n]{1,160}$/i;
const SETUP_WAIT = /\b(connect|connection|authenticat|sign[- ]?in|log[- ]?in|setup|set up|account)/i;

/**
 * Split a trailing wait label off an agent reply, so it can render as a
 * system notice instead of as reply prose. Only a last paragraph of its own
 * qualifies; a reply that merely mentions waiting keeps its text.
 */
export function splitTrailingWaitNotice(text: string): { body: string; notice: string | null } {
  const trimmed = text.trimEnd();
  const breakAt = trimmed.lastIndexOf("\n\n");
  const last = trimmed.slice(breakAt < 0 ? 0 : breakAt + 2).trim();
  if (!WAIT_NOTICE_LINE.test(last)) return { body: text, notice: null };
  return { body: breakAt < 0 ? "" : trimmed.slice(0, breakAt).trimEnd(), notice: last.replace(/\.$/, "") };
}

/**
 * A control-plane wait (a connection or setup the run yielded to) shown as a
 * compact system row: smaller, muted, with an icon, never in reply type.
 */
export function TaskChatWaitNotice({ text, className }: { text: string; className?: string }) {
  const Icon = SETUP_WAIT.test(text) ? Plug : Hourglass;
  return (
    <div
      role="status"
      data-testid="task-chat-wait-notice"
      className={cn(
        "inline-flex max-w-full items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground",
        className,
      )}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{text}</span>
    </div>
  );
}
