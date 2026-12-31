import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { diffDocuments, mapThroughChanges } from "./review/diff-documents";

export const REMOTE_UPDATE = "documentRemoteUpdate";

export function readPendingInput(editor: Editor) {
  const { domObserver } = editor.view as unknown as { domObserver?: { forceFlush: () => void; flush: () => void } };
  domObserver?.forceFlush();
  domObserver?.flush();
}

export function replaceDocument(editor: Editor, next: ProseMirrorNode, options: { isUndoable?: boolean } = {}) {
  readPendingInput(editor);
  const { doc, tr, selection } = editor.state;
  const changes = diffDocuments(doc, next);
  const start = doc.content.findDiffStart(next.content);
  if (start !== null) {
    let { a: endA, b: endB } = doc.content.findDiffEnd(next.content)!;
    const overlap = start - Math.min(endA, endB);
    if (overlap > 0) {
      endA += overlap;
      endB += overlap;
    }
    tr.replace(start, endA, next.slice(start, endB));
    if (!tr.doc.content.eq(next.content)) tr.replaceWith(0, tr.doc.content.size, next.content);
    if (selection instanceof TextSelection) {
      const resolve = (position: number) =>
        tr.doc.resolve(Math.max(0, Math.min(mapThroughChanges(changes, position), tr.doc.content.size)));
      tr.setSelection(TextSelection.between(resolve(selection.anchor), resolve(selection.head)));
    }
  }
  if (JSON.stringify(doc.attrs.page) !== JSON.stringify(next.attrs.page)) tr.setDocAttribute("page", next.attrs.page);
  if (!tr.docChanged) return;
  tr.setMeta(REMOTE_UPDATE, true);
  if (!options.isUndoable) tr.setMeta("addToHistory", false);
  editor.view.dispatch(tr);
}
