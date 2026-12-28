import { MessageCircle } from "lucide-react";
import { ANALYTICS_MASK_CLASS, ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { directChatPath } from "@/lib/direct-chat-path";
import type { UnreadDirectChat } from "@/lib/inbox";
import { Link } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";
import { uiStyle } from "@/lib/ui-refresh";
import { cn } from "@/lib/utils";
import { InboxArchiveButton } from "../IssueRow";
import type { ChatShareInboxUnreadState } from "./ChatShareInboxRow";

/**
 * A conversation with a person that holds unread text messages, in the Inbox
 * list. The whole row opens the conversation, and reading it there removes
 * the row.
 */
export function DirectChatInboxRow({
  chat,
  senderName,
  unreadState = null,
  onMarkRead,
  onArchive,
  archiveDisabled,
  selected = false,
  className,
}: {
  chat: UnreadDirectChat;
  senderName: string;
  unreadState?: ChatShareInboxUnreadState;
  onMarkRead?: () => void;
  onArchive?: () => void;
  archiveDisabled?: boolean;
  selected?: boolean;
  className?: string;
}) {
  const showUnreadSlot = unreadState !== null;
  const showUnreadDot = unreadState === "visible" || unreadState === "fading";
  const { count, latestBody, latestBodyCut, latestAt } = chat.unreadText;

  return (
    <div className={cn("group py-2.5 pl-4 pr-2 sm:py-2", className)} data-direct-chat-row={chat.userId}>
      <div className="flex items-start gap-2 sm:items-center">
        {showUnreadSlot ? (
          <span className="hidden sm:inline-flex h-4 w-4 shrink-0 items-center justify-center self-center">
            {showUnreadDot ? (
              <button
                type="button"
                onClick={onMarkRead}
                className={cn(
                  "inline-flex h-4 w-4 items-center justify-center rounded-full transition-colors",
                  uiStyle("hover:bg-blue-500/20", "hover:bg-selected"),
                )}
                aria-label="Mark as read"
              >
                <span className={cn(
                  "block h-2 w-2 rounded-full transition-opacity duration-300",
                  uiStyle("bg-blue-600 dark:bg-blue-400", "bg-interactive"),
                  unreadState === "fading" ? "opacity-0" : "opacity-100",
                )} />
              </button>
            ) : (
              <span className="inline-flex h-4 w-4" aria-hidden="true" />
            )}
          </span>
        ) : null}
        <Link
          to={directChatPath(chat.userId)}
          className={cn(
            "flex min-w-0 flex-1 items-start gap-2 no-underline text-inherit transition-colors",
            selected ? "hover:bg-transparent" : "hover:bg-accent/50",
          )}
        >
          {!showUnreadSlot && <span className="hidden h-2 w-2 shrink-0 sm:inline-flex" aria-hidden="true" />}
          <span className="hidden h-3.5 w-3.5 shrink-0 sm:inline-flex" aria-hidden="true" />
          <span className="mt-0.5 shrink-0 rounded-md bg-muted p-1.5 sm:mt-0">
            <MessageCircle className="h-4 w-4 text-muted-foreground" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="line-clamp-2 text-sm font-medium sm:truncate sm:line-clamp-none">
              {senderName} sent {count === 1 ? "a message" : `${count} messages`}
            </span>
            <span className="mt-1 flex min-w-0 items-center gap-x-2 text-xs text-muted-foreground">
              {/* A preview cut by the server can hold part of a credential that is no longer recognized. */}
              <span className={cn("min-w-0 truncate", latestBodyCut ? ANALYTICS_MASK_CLASS : ANALYTICS_WORK_CONTENT_CLASS)}>{latestBody}</span>
              <span className="shrink-0">{timeAgo(latestAt)}</span>
            </span>
          </span>
        </Link>
        {onArchive ? (
          <div className="hidden shrink-0 items-center gap-2 sm:flex">
            <InboxArchiveButton onArchive={onArchive} disabled={archiveDisabled} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
