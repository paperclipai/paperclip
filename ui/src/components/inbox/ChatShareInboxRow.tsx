import type { ReceivedChatShareSummary } from "@paperclipai/shared";
import { MessageSquareShare } from "lucide-react";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { describeChatShareItems } from "@/lib/inbox";
import { directChatPath } from "@/lib/direct-chat-path";
import { Link } from "@/lib/router";
import { timeAgo } from "@/lib/timeAgo";
import { uiStyle } from "@/lib/ui-refresh";
import { cn } from "@/lib/utils";
import { InboxArchiveButton } from "../IssueRow";

/** `null` leaves out the unread slot, as on tabs that do not track read state. */
export type ChatShareInboxUnreadState = "visible" | "fading" | "hidden" | null;

export function chatShareDetailPath(shareId: string): string {
  return `/shares/${shareId}`;
}

/**
 * Where a received share is read: the conversation with the person who sent
 * it, opened at the share. A share that the viewer sent to themself has no
 * conversation, so it opens on the share page.
 */
export function receivedChatSharePath(
  share: Pick<ReceivedChatShareSummary, "id" | "createdByUserId">,
  viewerUserId?: string | null,
): string {
  if (viewerUserId && share.createdByUserId === viewerUserId) return chatShareDetailPath(share.id);
  return directChatPath(share.createdByUserId, share.id);
}

/** A received share in the Inbox list. The whole row opens the conversation it arrived in. */
export function ChatShareInboxRow({
  share,
  viewerUserId,
  senderName,
  unreadState = null,
  onMarkRead,
  onArchive,
  archiveDisabled,
  selected = false,
  className,
}: {
  share: ReceivedChatShareSummary;
  /** The signed-in person, so a share they sent to themself opens on the share page. */
  viewerUserId?: string | null;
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
  const note = share.note?.trim();

  return (
    <div className={cn("group py-2.5 pl-4 pr-2 sm:py-2", className)} data-chat-share-row={share.id}>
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
          to={receivedChatSharePath(share, viewerUserId)}
          className={cn(
            "flex min-w-0 flex-1 items-start gap-2 no-underline text-inherit transition-colors",
            selected ? "hover:bg-transparent" : "hover:bg-accent/50",
          )}
        >
          {!showUnreadSlot && <span className="hidden h-2 w-2 shrink-0 sm:inline-flex" aria-hidden="true" />}
          <span className="hidden h-3.5 w-3.5 shrink-0 sm:inline-flex" aria-hidden="true" />
          <span className="mt-0.5 shrink-0 rounded-md bg-muted p-1.5 sm:mt-0">
            <MessageSquareShare className="h-4 w-4 text-muted-foreground" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="line-clamp-2 text-sm font-medium sm:truncate sm:line-clamp-none">
              {senderName} shared {describeChatShareItems(share)}
            </span>
            <span className="mt-1 flex min-w-0 items-center gap-x-2 text-xs text-muted-foreground">
              <span className={cn("min-w-0 truncate", ANALYTICS_WORK_CONTENT_CLASS)}>
                {share.issueIdentifier ? <span className="mr-1.5 font-mono">{share.issueIdentifier}</span> : null}
                {share.issueTitle}
              </span>
              <span className="shrink-0">{timeAgo(share.createdAt)}</span>
            </span>
            {note ? (
              <span className={cn("mt-1 block truncate text-xs text-muted-foreground", ANALYTICS_WORK_CONTENT_CLASS)}>
                {note}
              </span>
            ) : null}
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
