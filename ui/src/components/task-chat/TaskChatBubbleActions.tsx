import { isUuidLike } from "@paperclipai/shared";
import type {
  FeedbackDataSharingPreference,
  FeedbackVoteValue,
} from "@paperclipai/shared";
import { useCopyAction } from "@/lib/use-copy-action";
import { IssueChatFeedbackButtons } from "@/components/AgentBubbleActionRow";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { DeleteAgentCommentDialog } from "@/components/DeleteAgentCommentDialog";
import type { TaskChatMessageItem } from "./task-chat-model";
import { messageExcerpt } from "@/lib/message-thread";
import { MessageCopyLinkButton, MessageReactButton, MessageReplyButton } from "./MessageThreadControls";
import { Check, Copy, X, Info, Trash2 } from "lucide-react";
import { useState } from "react";

/** Feedback-vote wiring for an agent bubble, resolved per comment by the host. */
export interface TaskChatBubbleFeedback {
  activeVote: FeedbackVoteValue | null;
  sharingPreference: FeedbackDataSharingPreference;
  termsUrl: string | null;
  onVote: (
    vote: FeedbackVoteValue,
    options?: { allowSharing?: boolean; reason?: string },
  ) => Promise<void>;
}

/**
 * Compact copy · 👍 · 👎 cluster prepended to an agent bubble's footer line
 * (PAP-413), leading the "✓ Worked · …" turn summary (or the bare timestamp
 * when the reply had no run activity). It reuses the shared
 * {@link IssueChatFeedbackButtons}; the timestamp stays owned by the
 * summary/bubble, so it is not duplicated here.
 */
export function TaskChatBubbleActions({
  copyText,
  message,
  feedback,
  fastResponse,
  onDelete,
}: {
  copyText?: string;
  message?: Pick<TaskChatMessageItem, "id" | "text" | "authorName" | "isCurrentUser" | "reactions">;
  fastResponse?: boolean;
  onDelete?: () => void;
  feedback?: TaskChatBubbleFeedback | null;
}) {
  const { copied, failed, copy } = useCopyAction(2000);
  const label = failed ? "Couldn’t copy message" : "Copy message";
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);

  return (
    <div className="flex items-center gap-0.5" data-testid="task-chat-bubble-actions">
      {message && isUuidLike(message.id) ? <>
        <MessageReplyButton target={{ id: message.id, authorName: message.isCurrentUser ? "yourself" : message.authorName ?? "Agent",
          excerpt: messageExcerpt(message.text) || "Attachment" }} />
        <MessageReactButton messageId={message.id} reactions={message.reactions ?? []} />
      </> : null}
      {copyText !== undefined ? (
        <button
          type="button"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title={label}
          aria-label={label}
          onClick={() => {
            void copy(copyText);
          }}
        >
          {copied ? (
            <Check className="h-3.5 w-3.5" />
          ) : failed ? (
            <X className="h-3.5 w-3.5 text-destructive" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </button>
      ) : null}
      {message && isUuidLike(message.id) ? (
        <MessageCopyLinkButton messageId={message.id} />
      ) : null}
      {fastResponse && <Popover><PopoverTrigger asChild><button type="button" aria-label="Message details" title="Message details" className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"><Info className="h-3.5 w-3.5" /></button></PopoverTrigger><PopoverContent className="text-xs">Paperclip generated the opening acknowledgement while the agent prepared a reply.</PopoverContent></Popover>}
      {feedback ? (
        <IssueChatFeedbackButtons
          activeVote={feedback.activeVote}
          sharingPreference={feedback.sharingPreference}
          termsUrl={feedback.termsUrl}
          onVote={feedback.onVote}
        />
      ) : null}
      {onDelete ? (
        <>
          <button
            type="button"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-destructive"
            title="Delete comment"
            aria-label="Delete comment"
            onClick={() => setDeleteDialogOpen(true)}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
          <DeleteAgentCommentDialog
            open={deleteDialogOpen}
            onOpenChange={setDeleteDialogOpen}
            onConfirm={onDelete}
          />
        </>
      ) : null}
    </div>
  );
}
