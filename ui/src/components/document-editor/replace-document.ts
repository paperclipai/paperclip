import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { TextSelection, type EditorState, type Selection, type Transaction } from "@tiptap/pm/state";
import { Transform, type Step } from "@tiptap/pm/transform";
import { DocumentSource } from "./markdown/document-source";
import { changedBlocks, diffWords, diffDocuments, mapThroughChanges, withUnchangedBlocks, type DocumentChange } from "./review/diff-documents";

export const REMOTE_UPDATE = "documentRemoteUpdate";

export function readPendingInput(editor: Editor) {
  const { domObserver } = editor.view as unknown as { domObserver?: { forceFlush: () => void; flush: () => void } };
  domObserver?.forceFlush();
  domObserver?.flush();
}

function replaceText(tr: Transform, before: ProseMirrorNode, after: ProseMirrorNode, start: number): boolean {
  const trial = new Transform(tr.doc);
  for (const { fromA, toA, fromB, toB } of [...diffWords(before, after)].reverse()) {
    trial.replace(start + fromA, start + toA, after.slice(fromB, toB));
  }
  if (!trial.doc.resolve(start).parent.content.eq(after.content)) return false;
  for (const step of trial.steps) tr.step(step);
  return true;
}

function replaceChildren(tr: Transform, before: ProseMirrorNode, after: ProseMirrorNode, start: number) {
  for (const { before: old, after: next, from, to } of changedBlocks(before, after).reverse()) {
    const [a, b] = [old[0], next[0]];
    const isSameNode = old.length === 1 && next.length === 1 && a!.sameMarkup(b!) && !a!.isLeaf;
    if (isSameNode && !a!.isTextblock) replaceChildren(tr, a!, b!, start + from + 1);
    else if (!isSameNode || !replaceText(tr, a!, b!, start + from + 1)) tr.replaceWith(start + from, start + to, next);
  }
}

function replacePage(tr: Transform, before: ProseMirrorNode, after: ProseMirrorNode) {
  if (JSON.stringify(before.attrs.page) !== JSON.stringify(after.attrs.page)) tr.setDocAttribute("page", after.attrs.page);
}

export function stepsBetween(before: ProseMirrorNode, after: ProseMirrorNode): Step[] {
  const transform = new Transform(before);
  replaceChildren(transform, before, after, 0);
  replacePage(transform, before, after);
  return transform.steps;
}

function placeSelection(tr: Transaction, selection: Selection, changes: readonly DocumentChange[]) {
  if (!(selection instanceof TextSelection)) return;
  const resolve = (position: number) =>
    tr.doc.resolve(Math.max(0, Math.min(mapThroughChanges(changes, position), tr.doc.content.size)));
  tr.setSelection(TextSelection.between(resolve(selection.anchor), resolve(selection.head)));
}

function textBeforeCursor({ selection }: EditorState): string {
  const before = selection instanceof TextSelection && selection.empty ? selection.$head.nodeBefore : null;
  return before?.isText ? before.text! : "";
}

export function restoreTypedSpace(editor: Editor, before: EditorState) {
  const { parent, parentOffset } = before.selection.$head;
  if (parent.type.spec.code || parentOffset < parent.content.size) return;
  const typed = textBeforeCursor(before);
  const space = /\s+$/.exec(typed)?.[0];
  if (!space) return;
  const text = textBeforeCursor(editor.state);
  if (!text || /\s$/.test(text) || !typed.trimEnd().endsWith(text.at(-1)!)) return;
  editor.view.dispatch(editor.state.tr.insertText(space).setMeta("addToHistory", false));
}

export function restoreSelection(editor: Editor, { doc, selection }: EditorState) {
  const { tr } = editor.state;
  placeSelection(tr, selection, diffDocuments(doc, tr.doc));
  if (tr.selectionSet) editor.view.dispatch(tr);
}

export function replaceDocument(
  editor: Editor,
  next: ProseMirrorNode,
  options: { isUndoable?: boolean; prepare?: (transaction: Transaction) => void } = {},
) {
  readPendingInput(editor);
  const { doc, tr, selection } = editor.state;
  const changes = diffDocuments(doc, next);
  if (!doc.content.eq(next.content)) {
    replaceChildren(tr, doc, next, 0);
    if (!tr.doc.content.eq(next.content)) tr.replaceWith(0, tr.doc.content.size, next.content);
    placeSelection(tr, selection, changes);
  }
  replacePage(tr, doc, next);
  options.prepare?.(tr);
  if (!tr.docChanged && !options.prepare) return;
  tr.setMeta(REMOTE_UPDATE, true);
  if (!options.isUndoable) tr.setMeta("addToHistory", false);
  editor.view.dispatch(tr);
}

export function changeMarkdown(editor: Editor, before: string, after: string) {
  const [parsed, next] = [before, after].map((markdown) => new DocumentSource(editor.schema, markdown).doc) as [ProseMirrorNode, ProseMirrorNode];
  replaceDocument(editor, withUnchangedBlocks(editor.state.doc, parsed, next));
}
