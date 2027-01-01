import { Button } from "@/components/ui/button";
import { WAITING_MESSAGE, type EditableDocument, type useEditableDocument } from "@/hooks/useEditableDocument";
import { uiStyle } from "@/lib/ui-refresh";
import { cn } from "@/lib/utils";

type SavingEditor = Pick<
  ReturnType<typeof useEditableDocument<EditableDocument>>,
  "conflictDoc" | "saveError" | "isWaitingForConnection" | "saveStatus" | "isDirty" | "isSaving" | "saveDraft" | "reloadLatestFromConflict"
>;

function saveLabel({ conflictDoc, saveError, isWaitingForConnection, isDirty, saveStatus }: SavingEditor): string | null {
  if (conflictDoc) return "Conflict";
  if (isWaitingForConnection) return WAITING_MESSAGE;
  if (saveError) return "Not saved";
  if (isDirty || saveStatus === "saving") return "Saving…";
  return saveStatus === "saved" ? "Saved" : null;
}

export function DocumentSaveStatus({ editor }: { editor: SavingEditor }) {
  const label = saveLabel(editor);
  const needsAttention = Boolean(editor.conflictDoc || editor.saveError || editor.isWaitingForConnection);
  return label ? (
    <span
      data-testid="document-save-status"
      role="status"
      data-settled={needsAttention ? undefined : ""}
      className={cn("document-save-status px-1 text-xs text-muted-foreground", needsAttention && "text-warning")}
    >
      {label}
    </span>
  ) : null;
}

export function DocumentSaveNotices({ editor }: { editor: SavingEditor }) {
  const { conflictDoc, saveError, isWaitingForConnection, isSaving } = editor;
  return (
    <>
      {conflictDoc ? (
        <div
          data-testid="document-edit-conflict-banner"
          className={cn("rounded-md border px-3 py-3", uiStyle(
            "border-amber-500/30 bg-amber-500/5",
            "border-warning/30 bg-warning-surface",
          ))}
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-0.5">
              <p className={uiStyle("text-sm font-medium text-amber-800 dark:text-amber-200", "text-sm font-medium text-warning")}>
                Document changed elsewhere
              </p>
              <p className="text-xs text-muted-foreground">
                {`Revision ${conflictDoc.latestRevisionNumber} was saved while you were editing. Autosave is paused.`}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Button type="button" variant="outline" size="sm" onClick={editor.reloadLatestFromConflict}>
                Reload latest
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={isSaving}
                onClick={() => void editor.saveDraft({ overrideBaseRevisionId: conflictDoc.latestRevisionId })}
              >
                {isSaving ? "Saving…" : "Overwrite"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {saveError && !isWaitingForConnection ? (
        <div
          data-testid="document-edit-error-banner"
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-danger-surface px-3 py-2 text-xs text-destructive"
        >
          <span>{saveError}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs"
            disabled={isSaving}
            onClick={() => void editor.saveDraft()}
          >
            Retry
          </Button>
        </div>
      ) : null}
    </>
  );
}
