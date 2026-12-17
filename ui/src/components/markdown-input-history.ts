import type { KeyboardEvent } from "react";

export type InputHistoryDirection = "older" | "newer" | "cancel" | "compose";

export function inputHistoryDirection(event: KeyboardEvent<HTMLElement>): InputHistoryDirection | undefined {
  if (event.nativeEvent.isComposing || event.keyCode === 229 ||
    event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key === "ArrowUp") return "older";
  if (event.key === "ArrowDown") return "newer";
  if (event.key === "Escape") return "cancel";
}

/**
 * The whole composer around `target`. Code blocks and table cells are nested
 * editors, so their own edges are not the edges of the message.
 */
export function inputHistoryEditor(target: HTMLElement, boundary: HTMLElement): HTMLElement | null {
  let editor = target.closest<HTMLElement>('[contenteditable="true"]');
  for (let outer = editor?.parentElement?.closest<HTMLElement>('[contenteditable="true"]');
    outer && boundary.contains(outer);
    outer = outer.parentElement?.closest<HTMLElement>('[contenteditable="true"]')) editor = outer;
  return editor && boundary.contains(editor) ? editor : null;
}

export function isAtInputHistoryEdge(editor: HTMLElement, selection: Selection, direction: InputHistoryDirection): boolean {
  const caret = selection.getRangeAt(0);
  const range = editor.ownerDocument.createRange();
  const walker = editor.ownerDocument.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  let first: DOMRect | undefined;
  let last: DOMRect | undefined;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    // Skip controls such as a code block's language picker.
    if (!node.textContent || node.parentElement?.closest("[contenteditable]")?.getAttribute("contenteditable") === "false") continue;
    range.selectNodeContents(node);
    for (const line of Array.from(range.getClientRects())) {
      if (line.height === 0) continue;
      if (!first || line.top < first.top) first = line;
      if (!last || line.bottom > last.bottom) last = line;
    }
  }
  if (first && last && first.top < last.bottom && last.top < first.bottom) return true;
  const edge = direction === "older" ? first : last;
  const bounds = caret.getBoundingClientRect();
  if (edge && bounds.height > 0) return bounds.top < edge.bottom && bounds.bottom > edge.top;
  range.selectNodeContents(editor);
  if (direction === "older") range.setEnd(caret.startContainer, caret.startOffset);
  else range.setStart(caret.startContainer, caret.startOffset);
  return range.toString() === "";
}
