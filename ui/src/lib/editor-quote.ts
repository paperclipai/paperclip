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
  quote: DraftQuote;
  current: () => boolean;
  atEnd: boolean;
}

export interface QuoteTarget {
  rich: () => LexicalEditor | null;
  textarea: () => HTMLTextAreaElement | null;
  ready: () => boolean;
  beforeRichInsert?: () => void;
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
  const lines = text.replace(/[\\`*_{}\[\]()<>#+\-.!|~&]/g, "\\$&").split("\n");
  const quoted = lines.map((line, index) => line.trim() && lines[index + 1]?.trim() ? `> ${line}\\` : `> ${line}`);
  return `${quoted.join("\n")} [Original comment](<${href}>)`;
}

export function insertPlainQuote(textarea: HTMLTextAreaElement, quote: DraftQuote, atEnd: boolean) {
  const document = textarea.ownerDocument;
  const inside = document.activeElement === textarea && textarea.selectionStart === textarea.selectionEnd && !atEnd;
  const at = inside ? textarea.selectionStart : textarea.value.length;
  const before = textarea.value.slice(0, at);
  const after = textarea.value.slice(at);
  const prefix = before ? "\n".repeat(Math.max(0, 2 - (before.match(/\n*$/)?.[0].length ?? 0))) : "";
  const suffix = after ? "\n".repeat(Math.max(0, 2 - (after.match(/^\n*/)?.[0].length ?? 0))) : "";
  const text = prefix + plainQuote(quote) + suffix;
  textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(at, at);
  if (typeof document.execCommand === "function" && document.execCommand("insertText", false, text)) return;
  textarea.setRangeText(text, at, at, "end");
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

export function createQuoteQueue(target: QuoteTarget) {
  let composing = false;
  let pending: DraftQuoteRequest | null = null;
  function apply() {
    const request = pending;
    if (!request || composing) return;
    pending = null;
    if (!request.current() || !target.ready()) return;
    const editor = target.rich();
    if (editor?.getRootElement()?.isConnected) {
      target.beforeRichInsert?.();
      insertRichQuote(editor, request.quote, request.atEnd);
      return;
    }
    const textarea = target.textarea();
    if (textarea?.isConnected && !textarea.readOnly) insertPlainQuote(textarea, request.quote, request.atEnd);
  }
  return {
    request(request: DraftQuoteRequest) {
      if (!request.current() || !target.ready()) return;
      pending = request;
      apply();
    },
    compositionStart() {
      composing = true;
    },
    compositionEnd() {
      composing = false;
      if (pending) requestAnimationFrame(apply);
    },
  };
}
