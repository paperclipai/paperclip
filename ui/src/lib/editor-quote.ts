import { $createLinkNode } from "@lexical/link";
import { $createQuoteNode } from "@lexical/rich-text";
import {
  $caretFromPoint, $createLineBreakNode, $createTextNode, $getNearestNodeFromDOMNode, $getRoot, $getSelection,
  $insertNodeToNearestRootAtCaret, $isParagraphNode, $isRangeSelection,
  HISTORY_MERGE_TAG, HISTORY_PUSH_TAG, type LexicalEditor,
} from "lexical";

export interface DraftQuote {
  text: string;
  href: string;
}

export interface DraftQuoteRequest {
  validate: () => Promise<DraftQuote | null>;
  current: () => boolean;
  atEnd: boolean;
}

export function insertRichQuote(editor: LexicalEditor, quote: DraftQuote, atEnd: boolean) {
  const root = editor.getRootElement();
  if (!root || !editor.isEditable()) return;
  const native = root.ownerDocument.getSelection();
  const canUseCaret = !atEnd && native?.isCollapsed && root.contains(native.anchorNode)
    && root.contains(root.ownerDocument.activeElement);

  const isEmptyDraft = editor.read(() => {
    const document = $getRoot();
    const first = document.getFirstChild();
    return document.getChildrenSize() === 1 && $isParagraphNode(first) && first.getChildrenSize() === 0;
  });
  if (isEmptyDraft) {
    // Lexical may have no current history entry before the first edit.
    // Record the existing blank paragraph so the quote can push it onto undo.
    editor.update(() => $getRoot().markDirty(), { tag: HISTORY_MERGE_TAG, discrete: true });
  }

  editor.update(() => {
    const selection = $getSelection();
    const link = $createLinkNode(quote.href).append($createTextNode("Original comment"));
    const block = $createQuoteNode();
    for (const [index, line] of quote.text.split("\n").entries()) {
      if (index > 0) block.append($createLineBreakNode());
      if (line) block.append($createTextNode(line));
    }
    block.append($createTextNode(" "), link);
    if (canUseCaret && $isRangeSelection(selection) && selection.isCollapsed()
      && native?.anchorNode && $getNearestNodeFromDOMNode(native.anchorNode)?.getKey() === selection.anchor.key
      && native.anchorOffset === selection.anchor.offset) {
      $insertNodeToNearestRootAtCaret(block, $caretFromPoint(selection.anchor, "next"));
    } else {
      $getRoot().append(block);
    }
    block.selectEnd();
  }, { tag: HISTORY_PUSH_TAG, discrete: true });
  root.focus({ preventScroll: true });
}

export function plainQuote({ text, href }: DraftQuote) {
  const escaped = text.replace(/[\\`*_{}\[\]()<>#+\-.!|~&]/g, "\\$&");
  return `${escaped.split("\n").map(line => `> ${line}`).join("\n")} [Original comment](<${href}>)`;
}
