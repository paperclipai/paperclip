import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { IssueAttachment } from "@paperclipai/shared";
import { Loader2, Undo2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { messageToDraft, restoreToComposer } from "@/lib/composer-restore";
import { queryKeys } from "@/lib/queryKeys";
import { undoMessage } from "@/lib/undo-message";

interface UndoMessageControl {
  /** The one message that can be undone. */
  messageId: string | null;
  open: () => void;
}

const UndoMessageContext = createContext<UndoMessageControl | null>(null);

/** Sits beside Copy under the person's last message, and nowhere else. */
export function UndoMessageButton({ messageId }: { messageId: string }) {
  const control = useContext(UndoMessageContext);
  if (!control || control.messageId !== messageId) return null;
  return (
    <button
      type="button"
      className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      title="Undo to this point"
      aria-label="Undo to this point"
      data-testid="task-chat-undo-message"
      onClick={control.open}
    >
      <Undo2 className="h-3.5 w-3.5" />
    </button>
  );
}

export function UndoMessageProvider({
  children, issueRefs, messageId, messageBody, attachments, agentWorking, draftKey, onRemoveMessage,
}: {
  children: ReactNode;
  /** The task's id, and the ref its queries are cached under when that differs. */
  issueRefs: readonly [string, ...string[]];
  messageId: string | null;
  messageBody: string | null;
  attachments: readonly IssueAttachment[];
  agentWorking: boolean;
  draftKey: string;
  onRemoveMessage: (commentId: string) => Promise<void> | void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const control = useMemo(() => ({
    messageId,
    open: () => { setError(null); setOpen(true); },
  }), [messageId]);

  async function confirm() {
    if (!messageId || pending) return;
    setPending(true);
    setError(null);
    const sent = {
      body: messageBody ?? "",
      attachments: attachments.filter((attachment) => attachment.issueCommentId === messageId),
    };
    try {
      const undone = await undoMessage(issueRefs[0], messageId);
      // A repeated request finds the message already undone and has no text to
      // give back, so use what was on screen.
      restoreToComposer(draftKey, messageToDraft(
        undone.body === null ? sent : { ...undone, body: undone.body },
      ));
      for (const id of [messageId, ...undone.undoneReplyIds]) await onRemoveMessage(id);
      // Wait for the runs, so an undone run does not flash back without its message.
      await Promise.all(issueRefs.map((ref) => queryClient.invalidateQueries({ queryKey: queryKeys.issues.runs(ref) })));
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The message could not be undone. Try again.");
    } finally {
      setPending(false);
      for (const ref of issueRefs) {
        for (const queryKey of [
          queryKeys.issues.detail(ref), queryKeys.issues.comments(ref), queryKeys.issues.interactions(ref),
          queryKeys.issues.attachments(ref), queryKeys.issues.activity(ref), queryKeys.issues.liveRuns(ref),
          queryKeys.issues.activeRun(ref), queryKeys.issues.queuedComments(ref),
        ]) void queryClient.invalidateQueries({ queryKey });
      }
    }
  }

  return (
    <UndoMessageContext.Provider value={control}>
      {children}
      <AlertDialog open={open} onOpenChange={(next) => { if (!pending) setOpen(next); }}>
        <AlertDialogContent
          data-testid="undo-message-dialog"
          // The restored message is in the composer, which takes the focus.
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Undo to this point?</AlertDialogTitle>
            <AlertDialogDescription>
              Your message goes back to the composer, and any reply to it is removed from the conversation.
              {agentWorking ? " The agent is still working and will be stopped first." : null}
            </AlertDialogDescription>
            <AlertDialogDescription>
              Only the conversation is undone. Files, tasks and anything else the agent changed stay as they are.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <Button type="button" autoFocus disabled={pending} onClick={() => void confirm()}>
              {pending ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden /> : null}
              {pending ? "Undoing…" : "Undo"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </UndoMessageContext.Provider>
  );
}
