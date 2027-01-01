import { isTextareaSelectionInList } from "./textarea-list-editing";

export type ComposerSubmitKey = "enter" | "mod-enter";

function nodeClosestList(node: Node | null): Element | null {
  if (!node) return null;
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest("li, ul, ol") ?? null;
}

/**
 * Determine whether the active selection or event target sits inside a rich
 * list item (or a markdown list line in a plain-text fallback textarea).
 * Used by composer wrappers so Shift+Tab dedents lists instead of triggering
 * wrapper-level shortcuts.
 */
export function isSelectionInsideList(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement) {
    return isTextareaSelectionInList(
      target.value,
      target.selectionStart ?? 0,
      target.selectionEnd ?? 0,
    );
  }

  if (typeof window !== "undefined") {
    const selection = window.getSelection();
    if (selection && selection.rangeCount > 0) {
      if (nodeClosestList(selection.anchorNode) || nodeClosestList(selection.focusNode)) {
        return true;
      }
      if (!selection.isCollapsed) {
        const range = selection.getRangeAt(0);
        const ancestor = range.commonAncestorContainer;
        const container = ancestor instanceof Element ? ancestor : ancestor.parentElement;
        if (container) {
          for (const li of container.querySelectorAll("li")) {
            if (typeof selection.containsNode === "function" && selection.containsNode(li, true)) {
              return true;
            }
          }
        }
      }
    }
  }

  return target instanceof Node && Boolean(nodeClosestList(target));
}
