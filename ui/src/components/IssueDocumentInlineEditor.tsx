import { forwardRef, useEffect, useImperativeHandle, useState } from "react";
import type { IssueDocument } from "@paperclipai/shared";
import { DocumentSaveNotices, DocumentSaveStatus } from "@/components/DocumentSaveState";
import { IssueDocumentEditor, type IssueDocumentEditorProps } from "@/components/IssueDocumentEditor";
import { useDocumentTabEditor } from "@/components/task-side-panel/useDocumentTabEditor";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { documentDisplayTitle } from "@/lib/issue-artifacts";

export interface IssueDocumentInlineEditorRef {
  flush: () => Promise<boolean>;
}

type InlineEditorProps = Pick<
  IssueDocumentEditorProps,
  "agentMap" | "userProfileMap" | "mentions" | "imageUploadHandler" | "locationHash"
> & {
  issueId: string;
  document: IssueDocument;
  hasTitle: boolean;
  onClose: () => void;
};

export const IssueDocumentInlineEditor = forwardRef<IssueDocumentInlineEditorRef, InlineEditorProps>(
  function IssueDocumentInlineEditor({ issueId, document: currentDocument, hasTitle, onClose, ...editorProps }, ref) {
    const editor = useDocumentTabEditor({
      companyId: currentDocument.companyId,
      issueId,
      documentKey: currentDocument.key,
      currentDoc: currentDocument,
      isHistoricalPreview: false,
    });
    const savedTitle = currentDocument.title ?? "";
    const [title, setTitle] = useState(savedTitle);
    useEffect(() => setTitle(savedTitle), [savedTitle]);
    const saveTitle = async () =>
      title.trim() === (editor.unsavedTitle ?? savedTitle) || editor.renameDocument(title.trim(), { keepsTitle: true });
    const flush = async () => (await saveTitle()) && editor.flush();
    useImperativeHandle(ref, () => ({ flush }));
    const close = async () => {
      if (await flush()) onClose();
    };

    return (
      <div
        className="space-y-3"
        onKeyDown={(event) => {
          if (event.defaultPrevented) return;
          if (event.key === "Escape") {
            event.preventDefault();
            void close();
          } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
            event.preventDefault();
            void editor.saveDraft();
          }
        }}
      >
        <DocumentSaveNotices editor={editor} />
        {hasTitle ? (
          <Input
            value={title}
            aria-label="Document title"
            placeholder="Optional title"
            disabled={!editor.canEdit}
            onChange={(event) => setTitle(event.target.value)}
            onBlur={() => void saveTitle()}
            onKeyDown={(event) => {
              if (event.key === "Enter") void saveTitle();
            }}
          />
        ) : null}
        <IssueDocumentEditor
          {...editorProps}
          issueId={issueId}
          document={currentDocument}
          getDocument={editor.getDocument}
          value={editor.draftBody}
          onChange={editor.updateDraftBody}
          mode={editor.mode}
          readOnly={!editor.canEdit}
          ariaLabel={`Edit ${currentDocument.title || currentDocument.key}`}
          autoFocus
          onFlush={flush}
          acceptSuggestions={editor.acceptSuggestions}
          live={editor.live}
          chrome={{
            title: documentDisplayTitle(currentDocument),
            onModeChange: (mode) => void editor.changeMode(mode),
            canEdit: editor.canEdit,
            canSuggest: true,
            editDisabledReason: currentDocument.lockedAt ? "Document is locked" : null,
            status: (
              <>
                <DocumentSaveStatus editor={editor} />
                <Button type="button" variant="ghost" size="sm" onClick={() => void close()}>Done</Button>
              </>
            ),
          }}
        />
      </div>
    );
  },
);
