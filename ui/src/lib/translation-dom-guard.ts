import { hasPageTranslationMarker } from "./browser-error-context";

interface GuardedMethods {
  removeChild: Node["removeChild"];
  insertBefore: Node["insertBefore"];
}

let installed: GuardedMethods | undefined;

function childOfParentContaining(parent: Node, node: Node): Node | null {
  let current: Node | null = node;
  while (current && current.parentNode !== parent) current = current.parentNode;
  return current;
}

function isTranslationWrapper(node: Node | null | undefined): node is Element {
  return !!node && node.nodeType === Node.ELEMENT_NODE && (node as Element).localName === "font";
}

/**
 * True when `child` is inside `parent` with a translation `<font>` wrapper
 * between them. React never renders `<font>`, so the wrapper is evidence that
 * a page translator moved the node even when it did not mark `<html>` (for
 * example, Microsoft Edge's translator).
 */
function wrappedByTranslation(parent: Node, child: Node): boolean {
  let wrapped = false;
  for (let current = child.parentNode; current; current = current.parentNode) {
    if (current === parent) return wrapped;
    if (isTranslationWrapper(current)) wrapped = true;
  }
  return false;
}

interface ReplacementTracker {
  inserted: WeakMap<Node, Element>;
  replacements: WeakMap<Node, Element>;
}

function isTextNode(node: Node | null | undefined): node is Text {
  return !!node && node.nodeType === Node.TEXT_NODE;
}

function recordReplacements(records: MutationRecord[], tracker: ReplacementTracker) {
  for (const record of records) {
    if (record.type !== "childList") continue;
    const added = record.addedNodes.length === 1 ? record.addedNodes[0] : null;
    const wrapper = isTranslationWrapper(added) ? added : null;
    if (record.removedNodes.length === 0) {
      if (!wrapper) continue;
      if (isTextNode(record.previousSibling)) tracker.inserted.set(record.previousSibling, wrapper);
      if (isTextNode(record.nextSibling)) tracker.inserted.set(record.nextSibling, wrapper);
      continue;
    }
    if (record.removedNodes.length !== 1) continue;
    const removed = record.removedNodes[0];
    if (!isTextNode(removed)) continue;
    if (wrapper) {
      tracker.replacements.set(removed, wrapper);
      continue;
    }
    if (record.addedNodes.length > 0) continue;
    const insertedWrapper = tracker.inserted.get(removed);
    if (insertedWrapper && (record.previousSibling === insertedWrapper || record.nextSibling === insertedWrapper)) {
      tracker.replacements.set(removed, insertedWrapper);
    }
  }
}

export function startTranslationDomGuard(): () => void {
  if (installed || typeof Node !== "function" || !Node.prototype) return () => {};
  const proto = Node.prototype;
  const native: GuardedMethods = { removeChild: proto.removeChild, insertBefore: proto.insertBefore };
  installed = native;

  const tracker: ReplacementTracker = { inserted: new WeakMap(), replacements: new WeakMap() };
  let observer: MutationObserver | undefined;
  if (typeof MutationObserver === "function" && typeof document !== "undefined" && document.documentElement) {
    observer = new MutationObserver((records) => recordReplacements(records, tracker));
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  const replacementInside = (parent: Node, node: Node): Element | null => {
    if (observer) recordReplacements(observer.takeRecords(), tracker);
    const replacement = tracker.replacements.get(node);
    return replacement && replacement.parentNode === parent ? replacement : null;
  };

  // A mismatched call would throw. The guard handles it when the page carries
  // the translation marker, or when the DOM itself shows that a translator
  // moved the node: an observed `<font>` replacement or wrapper. Translators
  // that do not mark `<html>` leave that evidence without the marker.
  proto.removeChild = function removeChild<T extends Node>(this: Node, child: T): T {
    if (child && child.parentNode !== this) {
      if (child.parentNode === null) {
        const replacement = replacementInside(this, child);
        if (replacement) {
          native.removeChild.call(this, replacement);
          return child;
        }
        if (hasPageTranslationMarker()) return child;
      } else if (this.contains(child) && (hasPageTranslationMarker() || wrappedByTranslation(this, child))) {
        return native.removeChild.call(child.parentNode, child) as T;
      }
    }
    return native.removeChild.call(this, child) as T;
  };

  proto.insertBefore = function insertBefore<T extends Node>(this: Node, node: T, child: Node | null): T {
    if (child && child.parentNode !== this) {
      if (child.parentNode === null) {
        const replacement = replacementInside(this, child);
        if (replacement || hasPageTranslationMarker()) return native.insertBefore.call(this, node, replacement) as T;
      } else if (this.contains(child) && (hasPageTranslationMarker() || wrappedByTranslation(this, child))) {
        return native.insertBefore.call(this, node, childOfParentContaining(this, child)) as T;
      }
    }
    return native.insertBefore.call(this, node, child) as T;
  };

  return () => {
    if (installed !== native) return;
    observer?.disconnect();
    proto.removeChild = native.removeChild;
    proto.insertBefore = native.insertBefore;
    installed = undefined;
  };
}
