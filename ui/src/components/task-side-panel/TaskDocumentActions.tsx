import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { IssueDocument } from "@paperclipai/shared";
import { Copy, Diff, History, Lock, Pencil, Trash2, Unlock } from "lucide-react";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { useToastActions } from "@/context/ToastContext";
import { documentDisplayTitle, isGeneralTaskDocumentKey } from "@/lib/issue-artifacts";
import { invalidateIssueDetails } from "@/lib/issueDetailCache";
import { queryKeys } from "@/lib/queryKeys";
import type { useDocumentTabEditor } from "./useDocumentTabEditor";

const MAX_KEY_LENGTH = 56;
const MAX_KEY_ATTEMPTS = 20;

export function documentKeyFromTitle(title: string): string {
  const key = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX_KEY_LENGTH)
    .replace(/^-+|-+$/g, "");
  if (!key) return "document";
  return isGeneralTaskDocumentKey(key) ? key : `${key}-document`;
}

async function createNewDocument(issueId: string, title: string, body: string): Promise<IssueDocument> {
  const base = documentKeyFromTitle(title);
  for (let attempt = 1; attempt <= MAX_KEY_ATTEMPTS; attempt += 1) {
    const key = attempt === 1 ? base : `${base}-${attempt}`;
    try {
      await issuesApi.getDocument(issueId, key);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
      return issuesApi.upsertDocument(issueId, key, { title, format: "markdown", body, baseRevisionId: null });
    }
  }
  throw new Error("A document with this name already exists. Choose another name.");
}

export function useDocumentActions({
  issueId,
  document,
  editor,
  onOpenDocument,
  onDocumentDeleted,
  getNextDocument,
}: {
  issueId: string;
  document: IssueDocument | null;
  editor: Pick<ReturnType<typeof useDocumentTabEditor>, "flush" | "getDocument" | "renameDocument">;
  onOpenDocument?: (document: Pick<IssueDocument, "key" | "title">) => void;
  onDocumentDeleted?: (documentKey: string) => void;
  getNextDocument: () => Pick<IssueDocument, "key" | "title"> | undefined;
}) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [dialog, setDialog] = useState<"rename" | "delete" | null>(null);
  const documentKey = document?.key ?? "";

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(issueId) });
    void invalidateIssueDetails(queryClient, issueId);
  };
  const report = (action: string) => (error: unknown) => {
    const { title, body } = describeError(error, { action });
    pushToast({ title, body, tone: "error" });
  };

  const lock = useMutation({
    mutationFn: async (isLocked: boolean) => {
      if (!isLocked) return issuesApi.unlockDocument(issueId, documentKey);
      if (!(await editor.flush())) throw new Error("Save the document first, then lock it.");
      return issuesApi.lockDocument(issueId, documentKey);
    },
    onError: report("change the lock"),
    onSettled: refresh,
  });
  const duplicate = useMutation({
    mutationFn: async () => {
      if (!(await editor.flush())) throw new Error("Save the document first, then duplicate it.");
      const source = editor.getDocument();
      return createNewDocument(issueId, `${documentDisplayTitle(source)} copy`, source.body);
    },
    onSuccess: (created) => {
      refresh();
      onOpenDocument?.(created);
    },
    onError: report("duplicate the document"),
  });
  const remove = useMutation({
    mutationFn: () => issuesApi.deleteDocument(issueId, documentKey),
    onSuccess: () => {
      const next = getNextDocument();
      setDialog(null);
      if (next) onOpenDocument?.(next);
      onDocumentDeleted?.(documentKey);
      refresh();
    },
    onError: report("delete the document"),
  });

  return {
    dialog,
    setDialog,
    lock,
    duplicate,
    remove,
    rename: async (title: string) => {
      const hasSaved = await editor.renameDocument(title);
      if (hasSaved) refresh();
      return hasSaved;
    },
    createDocument: async (title: string) => {
      if (!(await editor.flush())) throw new Error("Save this document first, then add a tab.");
      const created = await createNewDocument(issueId, title, "");
      refresh();
      onOpenDocument?.(created);
    },
  };
}

type DocumentActions = ReturnType<typeof useDocumentActions>;

export function DocumentMenuItems({
  document,
  actions,
  canDuplicate,
  canDelete,
  onOpenHistory,
  onCompare,
}: {
  document: IssueDocument;
  actions: DocumentActions;
  canDuplicate: boolean;
  canDelete: boolean;
  onOpenHistory: () => void;
  onCompare?: () => void;
}) {
  const isLocked = Boolean(document.lockedAt);
  return (
    <>
      <DropdownMenuItem disabled={isLocked} onSelect={() => actions.setDialog("rename")}>
        <Pencil className="size-4" aria-hidden />Rename…
      </DropdownMenuItem>
      {canDuplicate ? (
        <DropdownMenuItem disabled={actions.duplicate.isPending} onSelect={() => actions.duplicate.mutate()}>
          <Copy className="size-4" aria-hidden />Duplicate
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem onSelect={() => requestAnimationFrame(onOpenHistory)}>
        <History className="size-4" aria-hidden />Version history
      </DropdownMenuItem>
      {onCompare ? (
        <DropdownMenuItem onSelect={onCompare}><Diff className="size-4" aria-hidden />Compare versions</DropdownMenuItem>
      ) : null}
      <DropdownMenuItem disabled={actions.lock.isPending} onSelect={() => actions.lock.mutate(!isLocked)}>
        {isLocked ? <Unlock className="size-4" aria-hidden /> : <Lock className="size-4" aria-hidden />}
        {isLocked ? "Unlock" : "Lock"}
      </DropdownMenuItem>
      {canDelete && !isLocked ? (
        <>
          <DropdownMenuItem variant="destructive" onSelect={() => actions.setDialog("delete")}>
            <Trash2 className="size-4" aria-hidden />Delete…
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      ) : null}
    </>
  );
}

function RenameForm({ document, actions }: { document: IssueDocument; actions: DocumentActions }) {
  const [title, setTitle] = useState(documentDisplayTitle(document));
  const [isSaving, setIsSaving] = useState(false);
  const [hasFailed, setHasFailed] = useState(false);
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!title.trim() || isSaving) return;
        setIsSaving(true);
        setHasFailed(false);
        void actions.rename(title.trim()).then((hasSaved) => {
          setIsSaving(false);
          if (hasSaved) actions.setDialog(null);
          else setHasFailed(true);
        });
      }}
    >
      <Input autoFocus value={title} maxLength={200} aria-label="Document name" onChange={(event) => setTitle(event.target.value)} onFocus={(event) => event.target.select()} />
      {hasFailed ? <p role="alert" className="text-sm text-destructive">The new name was not saved. Try again.</p> : null}
      <DialogFooter className="flex-row items-center justify-between sm:justify-between">
        <Button type="button" variant="ghost" onClick={() => actions.setDialog(null)}>Cancel</Button>
        <Button type="submit" disabled={!title.trim() || isSaving}>{isSaving ? "Saving…" : "Rename"}</Button>
      </DialogFooter>
    </form>
  );
}

export function DocumentDialogs({ document, actions }: { document: IssueDocument; actions: DocumentActions }) {
  const close = (open: boolean) => {
    if (!open) actions.setDialog(null);
  };
  return (
    <>
      <Dialog open={actions.dialog === "rename"} onOpenChange={close}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader><DialogTitle>Rename document</DialogTitle></DialogHeader>
          <RenameForm document={document} actions={actions} />
        </DialogContent>
      </Dialog>
      <AlertDialog open={actions.dialog === "delete"} onOpenChange={close}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{`Delete “${documentDisplayTitle(document)}”?`}</AlertDialogTitle>
            <AlertDialogDescription>This removes the document, its comments and its version history. You can't undo this.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-row items-center justify-between sm:justify-between">
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: "destructive" })}
              disabled={actions.remove.isPending}
              onClick={(event) => {
                event.preventDefault();
                actions.remove.mutate();
              }}
            >
              {actions.remove.isPending ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
