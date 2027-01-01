import { useMemo, type ReactNode } from "react";
import { compactAdjacentErrors } from "../task-chat/adjacent-errors";
import type { IssueAttachment } from "@paperclipai/shared";
import { Check, Copy, Share } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useChatSharingEnabled } from "@/hooks/useChatSharingEnabled";
import { useCopyAction } from "@/lib/use-copy-action";
import { cn } from "@/lib/utils";
import { taskChatComposerSurfaceClasses } from "../task-chat/composer-surface";
import { TaskChatComposerDock } from "../task-chat/TaskChatComposerDock";
import type { TaskChatItem, TaskChatMessageItem } from "../task-chat/task-chat-model";
import { ChatShareComposer } from "./ChatShareComposer";
import { ChatShareSelectionProvider, useChatShareSelection } from "./selection";
import { describeSelection, selectionAsMarkdown } from "./share-items";

/**
 * Holds selection state for a thread, and turns it on only while the Chat
 * sharing setting is on. The provider is always in the tree: the setting
 * arrives after the thread is shown, and a wrapper that appeared then would
 * remount the thread and drop an upload in progress.
 *
 * `unsupported` turns sharing off for a thread that cannot show the selection
 * controls. A project chat lane is one: its messages and its composer are
 * drawn in the project feed, where the selection rows, header and dock are not.
 */
export function ChatShareScope({ items, unsupported = false, children }: { items: readonly TaskChatItem[]; unsupported?: boolean; children: ReactNode }) {
  const enabled = useChatSharingEnabled() && !unsupported;
  // Selection works on the rows the thread displays. The thread folds a
  // recovery message into the failure beside it, so that hidden row must not
  // be picked by Select all or a range.
  const shown = useMemo(() => (enabled ? compactAdjacentErrors(items).items : items), [enabled, items]);
  return (
    <ChatShareSelectionProvider items={shown} enabled={enabled}>
      {children}
    </ChatShareSelectionProvider>
  );
}

function useAttachmentsByComment(attachments: readonly IssueAttachment[]) {
  return useMemo(() => {
    const map = new Map<string, Array<{ name: string; contentType: string | null }>>();
    for (const attachment of attachments) {
      if (!attachment.issueCommentId) continue;
      const list = map.get(attachment.issueCommentId) ?? [];
      list.push({ name: attachment.originalFilename ?? "Attachment", contentType: attachment.contentType });
      map.set(attachment.issueCommentId, list);
    }
    return map;
  }, [attachments]);
}

function useSelectionText(attachments: readonly IssueAttachment[]): () => string {
  const selection = useChatShareSelection()!;
  const attachmentsByComment = useAttachmentsByComment(attachments);
  return () =>
    selectionAsMarkdown(selection.picked, {
      attachmentsByComment,
      authorName: (item: TaskChatMessageItem) => (item.isCurrentUser ? "You" : (item.authorName ?? "Someone")),
    });
}

function ActionBar({
  mobile,
  streamlined,
  attachments,
}: {
  mobile: boolean;
  streamlined: boolean;
  attachments: readonly IssueAttachment[];
}) {
  const selection = useChatShareSelection()!;
  const text = useCopyAction(2000);
  const none = selection.count === 0;
  const selectionText = useSelectionText(attachments);
  const copy = () => void text.copy(selectionText());
  const surface = taskChatComposerSurfaceClasses(mobile, streamlined, true);
  if (mobile) {
    const item =
      "flex min-h-14 flex-1 flex-col items-center justify-center gap-1 rounded-xl text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
    return (
      <div role="toolbar" aria-label="Selected messages" data-testid="chat-share-action-bar" className={cn(surface, "flex items-stretch gap-1")}>
        <button type="button" disabled={none} className={cn(item, "text-foreground hover:bg-(--selected)")} onClick={copy}>
          {text.copied ? <Check className="size-5" /> : <Copy className="size-5" />}
          <span role="status">{text.copied ? "Copied" : text.failed ? "Couldn’t copy" : "Copy"}</span>
        </button>
        <button
          type="button"
          disabled={none}
          className={cn(item, "bg-foreground text-background hover:bg-primary-hover")}
          onClick={() => selection.setStage("share")}
        >
          <Share className="size-5" />
          Share
        </button>
      </div>
    );
  }
  return (
    <div role="toolbar" aria-label="Selected messages" data-testid="chat-share-action-bar" className={cn(surface, "flex items-center gap-2")}>
      <p className="min-w-0 flex-1 truncate px-2 text-label text-muted-foreground">
        {none ? "Click anything in the thread to pick it. Shift-click picks everything in between." : describeSelection(selection.picked)}
      </p>
      <Button variant="ghost" size="sm" disabled={none} onClick={copy}>
        {text.copied ? <Check /> : <Copy />}
        <span role="status">{text.copied ? "Copied" : text.failed ? "Couldn’t copy" : "Copy"}</span>
      </Button>
      <Button size="sm" disabled={none} onClick={() => selection.setStage("share")}>
        <Share />
        Share
      </Button>
    </div>
  );
}

/**
 * What sits in the composer dock while messages are being picked. Returns null
 * at rest, so the host keeps its normal composer.
 */
export function ChatShareDock({
  companyId,
  issueId,
  currentUserId,
  mobile,
  streamlined,
  attachments,
}: {
  companyId: string | null | undefined;
  issueId: string | null;
  currentUserId: string | null | undefined;
  mobile: boolean;
  streamlined: boolean;
  attachments: readonly IssueAttachment[];
}) {
  const selection = useChatShareSelection();
  if (!selection || selection.stage === "rest") return null;
  if (selection.stage === "share" && companyId && issueId) {
    return <ShareStep companyId={companyId} issueId={issueId} currentUserId={currentUserId ?? null} mobile={mobile} streamlined={streamlined} attachments={attachments} />;
  }
  return <ActionBar mobile={mobile} streamlined={streamlined} attachments={attachments} />;
}

function ShareStep({ attachments, ...props }: Omit<Parameters<typeof ChatShareComposer>[0], "selectionText"> & { attachments: readonly IssueAttachment[] }) {
  return <ChatShareComposer {...props} selectionText={useSelectionText(attachments)} filesByComment={useAttachmentsByComment(attachments)} />;
}

/**
 * Hosts the thread's composer dock. While messages are being picked it shows
 * the selection actions instead, and asks the composer's own dock to hide.
 *
 * `children` renders the composer dock and is told whether to hide it. The
 * host adds no element of its own: the dock stays a direct child of the
 * thread, which the dock's layout rules select on, and it keeps one place in
 * the tree in both states, so a draft or an upload in progress survives.
 */
export function ChatShareDockHost({
  children,
  mobile,
  streamlined,
  ...dock
}: Omit<Parameters<typeof ChatShareDock>[0], "mobile" | "streamlined"> & {
  mobile: boolean;
  streamlined: boolean;
  children: (hidden: boolean) => ReactNode;
}) {
  const selection = useChatShareSelection();
  const active = selection != null && selection.stage !== "rest";
  return (
    <>
      {children(active)}
      {active ? (
        <TaskChatComposerDock mobile={mobile} streamlined={streamlined} pinned>
          <ChatShareDock mobile={mobile} streamlined={streamlined} {...dock} />
        </TaskChatComposerDock>
      ) : null}
    </>
  );
}
